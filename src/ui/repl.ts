/* ==========================================================================
   REPL  (src/ui/repl.ts)
   The interactive terminal loop: read a line, either run a slash command
   (/help, /plan, /build, /model, /compact, /undo, ...) or send the text to
   the agent as a new turn.

   Ctrl+C behaviour:
   - while the model or a command is running: stops it (abort)
   - while a question is open (approval, "switch to Build?"): answers no
   - at the normal prompt: first press shows a hint, a second press exits

   Ctrl+D (or piped input ending) exits cleanly. Summaries are printed after
   every turn by the Renderer's turn_end event.
   ========================================================================== */

import path from "node:path";
import { Agent } from "../agent/loop.ts";
import { GatewayError } from "../gateway/errors.ts";
import type { ChatProvider, GatewayModel } from "../gateway/client.ts";
import type { HarnessConfig } from "../config.ts";
import type { SessionStore } from "../session/store.ts";
import type { ApprovalAsker } from "../tools/types.ts";
import { formatNumber, terminalSafe } from "../util/text.ts";
import { bold, cyan, dim, green, red, yellow } from "./ansi.ts";
import type { LineReader } from "./input.ts";
import type { Renderer } from "./render.ts";

export interface ReplOptions {
  agent: Agent;
  store: SessionStore;
  config: HarnessConfig;
  /** Real absolute path of the project folder. */
  cwd: string;
  harnessHome: string;
  reader: LineReader;
  renderer: Renderer;
  ask: ApprovalAsker;
  provider: ChatProvider;
  version: string;
  resumed?: boolean;
  write?: (text: string) => void;
}

const SIGINT_WINDOW_MS = 1500;

export async function runRepl(options: ReplOptions): Promise<void> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const { reader, renderer, store, config, cwd, harnessHome, ask, provider } = options;
  let agent = options.agent;
  let currentController: AbortController | null = null;
  let lastPromptInterruptAt = 0;

  // Terminal is in "cooked" mode while a turn runs, so Ctrl+C arrives as a
  // real SIGINT signal. Use it to stop the current turn.
  const onProcessSigint = () => {
    if (currentController) {
      currentController.abort();
    } else {
      write("\n");
      process.exit(130);
    }
  };
  process.on("SIGINT", onProcessSigint);

  const newAgentFor = (sessionId: string): Agent =>
    new Agent({
      provider,
      store,
      config,
      sessionId,
      cwd,
      harnessHome,
      ask,
      emit: (event) => renderer.onEvent(event),
    });

  printBanner(options, agent, write);

  try {
    for (;;) {
      renderer.ensureNewLine();
      const raw = await readUserInput();
      if (raw === null) break;

      const text = raw.trim();
      if (text.length === 0) continue;

      if (text.startsWith("/")) {
        const shouldExit = await handleSlashCommand(text);
        if (shouldExit) break;
        continue;
      }

      // A normal message: run one agent turn.
      const controller = new AbortController();
      currentController = controller;
      try {
        await agent.runTurn(raw.replace(/\s+$/, ""), controller.signal);
      } catch (error) {
        renderer.ensureNewLine();
        printError(error, write);
      } finally {
        currentController = null;
      }
    }
  } finally {
    process.removeListener("SIGINT", onProcessSigint);
    renderer.ensureNewLine();
  }

  // ------------------------------------------------------------- helpers

  function promptText(): string {
    const mode = agent.mode === "plan" ? cyan("plan") : green("build");
    return `${mode}${dim(" › ")}`;
  }

  async function readUserInput(): Promise<string | null> {
    const first = await reader.ask(promptText(), {
      onInterrupt: () => {
        const now = Date.now();
        if (now - lastPromptInterruptAt < SIGINT_WINDOW_MS) return "cancel";
        lastPromptInterruptAt = now;
        return "Ctrl+C again to exit, or type /exit.";
      },
    });
    if (first === null) return null;
    lastPromptInterruptAt = 0;

    // A trailing backslash continues the message on the next line.
    let text = first;
    while (text.endsWith("\\") && !text.endsWith("\\\\")) {
      const next = await reader.ask(dim("... "), { onInterrupt: () => "cancel" });
      if (next === null) return text.slice(0, -1);
      text = text.slice(0, -1) + "\n" + next;
    }
    return text;
  }

  function printError(error: unknown, out: (text: string) => void): void {
    if (error instanceof GatewayError) {
      out(`${red("✗")} ${red(terminalSafe(error.message))}\n`);
    } else if (error instanceof Error) {
      out(`${red("✗")} Unexpected error: ${red(terminalSafe(error.message))}\n`);
    } else {
      out(`${red("✗")} Unexpected error: ${red(terminalSafe(String(error)))}\n`);
    }
  }

  async function handleSlashCommand(input: string): Promise<boolean> {
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(input);
    const name = (match?.[1] ?? "").toLowerCase();
    const argument = (match?.[2] ?? "").trim();

    switch (name) {
      case "exit":
      case "quit":
        return true;

      case "help":
        printHelp(write);
        return false;

      case "plan": {
        const changed = agent.setMode("plan", "user");
        write(changed ? `${green("✓")} Now in PLAN mode: read-only. The agent can inspect and design, but not change files or run commands.\n` : `${dim("Already in Plan mode.")}\n`);
        return false;
      }

      case "build": {
        const changed = agent.setMode("build", "user");
        write(changed ? `${green("✓")} Now in BUILD mode: edits and commands are allowed (each asks for approval).\n` : `${dim("Already in Build mode.")}\n`);
        return false;
      }

      case "model": {
        if (argument.length === 0) {
          write(`Current model: ${bold(agent.model)}\n${dim("Change it with /model <name>, or see /models for what is ready.")}\n`);
          return false;
        }
        if (/\s/.test(argument)) {
          write(`${red("✗")} Model names cannot contain spaces.\n`);
          return false;
        }
        agent.setModel(argument);
        write(`${green("✓")} Model for this session: ${bold(argument)}\n`);
        return false;
      }

      case "models": {
        await showModels();
        return false;
      }

      case "compact": {
        const controller = new AbortController();
        currentController = controller;
        write(dim("Summarising the conversation so far…") + "\n");
        try {
          const result = await agent.compact(controller.signal);
          if (result.ok) {
            write(`${green("✓")} ${terminalSafe(result.message)}\n`);
            if (result.usage && result.usage.totalTokens > 0) {
              write(dim(`  ${formatNumber(result.usage.totalTokens)} tokens${result.routedVia ? ` · via ${terminalSafe(result.routedVia)}` : ""}`) + "\n");
            }
            write(dim("  Older messages are now represented by the summary; they stay in the database.") + "\n");
          } else {
            write(`${red("✗")} ${terminalSafe(result.message)}\n`);
          }
        } finally {
          currentController = null;
        }
        return false;
      }

      case "undo": {
        try {
          const undone = await agent.undo();
          if (!undone) {
            write(dim("Nothing to undo in this session.") + "\n");
            return false;
          }
          if (undone.restored.length === 0 && undone.deleted.length === 0 && undone.failed.length === 0) {
            write(dim("Nothing to undo in this session.") + "\n");
            return false;
          }
          write(`${green("✓")} Undid the file changes of the last turn:\n`);
          for (const file of undone.restored) write(`  restored ${bold(shortPath(file))}\n`);
          for (const file of undone.deleted) write(`  removed ${bold(shortPath(file))} ${dim("(it did not exist before)")}\n`);
          for (const failure of undone.failed) write(`  ${red("could not restore")} ${shortPath(failure.path)}: ${terminalSafe(failure.message)}\n`);
        } catch (error) {
          printError(error, write);
        }
        return false;
      }

      case "status": {
        const session = agent.getSession();
        const usage = store.sessionUsage(session.id);
        const count = store.getMessageCount(session.id);
        const allowed = agent.gate.sessionAllowedTools();
        write(`${bold("Session")}  ${terminalSafe(session.title)}\n`);
        write(`${bold("Folder ")}  ${cwd}\n`);
        write(`${bold("Model  ")}  ${agent.model}\n`);
        write(`${bold("Mode   ")}  ${agent.mode.toUpperCase()}\n`);
        write(`${bold("History")}  ${count} message${count === 1 ? "" : "s"}${session.summary ? " · compacted summary in use" : ""}\n`);
        write(`${bold("Tokens ")}  ${formatNumber(usage.totalTokens)} used in this session\n`);
        write(`${bold("Always ")}  ${allowed.length > 0 ? allowed.join(", ") + " (approved for this run)" : "nothing auto-approved"}\n`);
        write(dim(`Session id: ${session.id}`) + "\n");
        return false;
      }

      case "reasoning": {
        const value = argument.toLowerCase();
        if (value === "on") renderer.setShowReasoning(true);
        else if (value === "off") renderer.setShowReasoning(false);
        else {
          write(dim("Use /reasoning on or /reasoning off.") + "\n");
          return false;
        }
        write(`${green("✓")} Showing the model's thinking text: ${value}\n`);
        return false;
      }

      case "new": {
        const previous = agent.getSession();
        const created = store.createSession({ cwd, model: previous.model, mode: agent.mode });
        agent = newAgentFor(created.id);
        lastPromptInterruptAt = 0;
        write(`${green("✓")} Started a new session in ${agent.mode.toUpperCase()} mode. The previous conversation is kept in the database.\n`);
        return false;
      }

      default:
        write(`${red("✗")} Unknown command "/${terminalSafe(name)}". Type /help to see the commands.\n`);
        return false;
    }
  }

  function shortPath(abs: string): string {
    const relative = path.relative(cwd, abs);
    return relative.length > 0 && !relative.startsWith("..") ? relative.split(path.sep).join("/") : abs;
  }

  async function showModels(): Promise<void> {
    if (!provider.listModels) {
      write(`${yellow("!")} This provider cannot list models.\n`);
      return;
    }
    write(dim("Fetching models from FreeLLMAPI…") + "\n");
    try {
      const models = await provider.listModels();
      const ready = models.filter((model) => model.ready);
      const unavailable = models.length - ready.length;
      if (ready.length === 0) {
        write(`${yellow("!")} FreeLLMAPI reported no ready models. Open the FreeLLMAPI dashboard and check your provider keys.\n`);
        return;
      }
      const routers = ready.filter((model) => model.router);
      const others = ready.filter((model) => !model.router).sort((a, b) => a.id.localeCompare(b.id));
      const ordered = [...routers, ...others];
      const width = Math.min(40, Math.max(...ordered.map((model) => model.id.length), 6));
      for (const model of ordered) {
        const marker = model.id === agent.model ? green("● ") : "  ";
        const meta = modelMeta(model);
        write(`${marker}${bold(model.id.padEnd(width))}${meta ? `  ${dim(meta)}` : ""}\n`);
      }
      if (unavailable > 0) {
        write(dim(`(${unavailable} more model${unavailable === 1 ? " is" : "s are"} listed but not ready right now)` ) + "\n");
      }
      write(dim('  "auto" lets FreeLLMAPI pick a ready model for each request. Change with /model <name>.') + "\n");
    } catch (error) {
      renderer.ensureNewLine();
      printError(error, write);
    }
  }
}

function modelMeta(model: GatewayModel): string {
  const parts: string[] = [];
  if (model.contextLength) {
    const n = model.contextLength;
    parts.push(n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M ctx` : n >= 1000 ? `${Math.round(n / 1000)}k ctx` : `${n} ctx`);
  }
  if (model.provider) parts.push(terminalSafe(model.provider));
  return parts.join(" · ");
}

function printHelp(write: (text: string) => void): void {
  write(
    [
      bold("Commands"),
      "  /help            show this help",
      "  /plan            switch to Plan mode (read-only: inspect and design, no changes)",
      "  /build           switch to Build mode (edit files and run commands)",
      "  /model [name]    show or change the model for this session",
      "  /models          list the models FreeLLMAPI can use right now",
      "  /compact         summarise older messages to free up context",
      "  /undo            restore the files changed by the last turn",
      "  /status          show session details, token use and auto-approved tools",
      "  /reasoning on|off  show or hide the model's thinking text",
      "  /new             start a fresh conversation in this folder",
      "  /exit, /quit     leave Harness (Ctrl+D also works)",
      "",
      bold("Modes"),
      '  Build mode: read, search, edit, write and run commands. Every edit, write and command asks',
      "  for approval: y = yes, n = no, a = always for this tool until you exit.",
      "  Plan mode: read, search and plan only. You can also just say what you want in plain words:",
      '  "plan this first, don\'t change anything" or "ok, go ahead and implement it".',
      "",
      bold("Tips"),
      "  - Ctrl+C stops the model or a running command; at the prompt press it twice to exit.",
      "  - End a line with \\ to write a multi-line message.",
      "  - Type /compact when a long conversation starts filling the context window.",
      "",
    ].join("\n"),
  );
}

function printBanner(options: ReplOptions, agent: Agent, write: (text: string) => void): void {
  const session = agent.getSession();
  write("\n");
  write(`${bold("Harness")} ${dim(`v${options.version}`)} ${dim("· coding agent powered by FreeLLMAPI")}\n\n`);
  write(`  ${dim("model  ")}  ${bold(agent.model)}\n`);
  write(`  ${dim("mode   ")}  ${bold(agent.mode.toUpperCase())}\n`);
  write(`  ${dim("folder ")}  ${options.cwd}\n`);
  if (options.resumed) {
    write(`  ${dim("session")}  "${terminalSafe(session.title)}"\n`);
  }
  write("\n");
  if (agent.mode === "plan") {
    write(`${dim("Read-only planning mode. /build or asking to go ahead switches to Build (with confirmation).")}\n\n`);
  }
  write(`${dim("Type")} /help ${dim("for commands.")} ${dim("Ask for a plan before changes, or just describe what you need. Ctrl+C stops a running turn.")}\n\n`);
}
