/* ==========================================================================
   AGENT LOOP  (src/agent/loop.ts)
   The "brain" of Harness. One Agent object represents one conversation
   (session). runTurn() takes one user message and keeps going until the
   model stops calling tools or the step limit is reached:

       user message
           |
           v
       build prompt (system + summary + trimmed transcript)  <- context.ts
           |
           v
       stream one model reply  (gateway)  -> text + tool calls
           |
           +-- no tool calls --> save reply, turn finished
           |
           +-- tool calls --> for each call:
                    validate arguments (Zod)
                    ask permission if needed (permissions.ts)
                    execute tool (tools/)
                    save result as a "tool" message
               then loop again: the model reads the results

   Safety rails:
   - maxSteps caps how many model calls one turn can make
   - Plan mode refuses write/exec tools even if the model asks for them
   - Ctrl+C (AbortSignal) stops the stream / running command; every tool
     call that never ran still gets a placeholder reply so the transcript
     stays valid for the next turn
   - "read before edit" is tracked per session in readFiles
   - before edit/write changes a file, a snapshot is stored for /undo
   - a session whose earlier messages were compacted sends only the summary
     plus newer messages
   ========================================================================== */

import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { HarnessConfig } from "../config.ts";
import type { ChatProvider } from "../gateway/client.ts";
import { GatewayError } from "../gateway/errors.ts";
import type { SessionRow, SessionStore, ToolCallStatus } from "../session/store.ts";
import { titleFromText } from "../session/store.ts";
import { PathError } from "../tools/paths.ts";
import {
  CONSULT_TOOL_NAMES,
  getTool,
  parseToolArguments,
  toolDefinitionsForTools,
  toolsForMode,
  toolsForNames,
  validateToolArguments,
} from "../tools/registry.ts";
import {
  ToolError,
  type ApprovalAsker,
  type ModeSwitchResult,
  type ToolContext,
  type ToolResult,
  type ToolSpec,
} from "../tools/types.ts";
import type { Mode, TodoItem, ToolCall, Usage } from "../types.ts";
import { formatBytes, oneLine } from "../util/text.ts";
import { compactConversation, type CompactResult } from "./compact.ts";
import { buildModelContext } from "./context.ts";
import type { AgentEvent, TurnEndReason, TurnResult } from "./events.ts";
import { PermissionGate } from "./permissions.ts";
import { buildSystemPrompt, loadAgentsFiles, type AgentsFile } from "./prompt.ts";
import { undoLastTurn, type UndoResult } from "./undo.ts";

const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;

export interface AgentOptions {
  provider: ChatProvider;
  store: SessionStore;
  config: HarnessConfig;
  sessionId: string;
  /** Real absolute path of the project folder. */
  cwd: string;
  /** Folder holding config.json, harness.db and the optional global AGENTS.md. */
  harnessHome: string;
  /** Asks the user to approve a tool run or a mode switch. */
  ask: ApprovalAsker;
  /** Receives progress events for the UI. */
  emit: (event: AgentEvent) => void;
  /** Extra system-prompt section describing the office team and Team line state. */
  teamPrompt?: () => string;
  /** Team line delivery: ask another teammate's model and return its reply. */
  messageTeammate?: (to: string, message: string, signal: AbortSignal) => Promise<ToolResult>;
  /** True when this turn is a read-only answer to another teammate's message. */
  consult?: boolean;
  /** Extra context added to the prompt during a consultation. */
  consultNote?: string;
  /** Optional cap on model-call steps for this agent (defaults to config.maxSteps). */
  maxSteps?: number;
}

export class Agent {
  readonly sessionId: string;
  readonly cwd: string;
  readonly store: SessionStore;
  readonly config: HarnessConfig;
  readonly gate: PermissionGate;

  model: string;
  mode: Mode;

  readonly provider: ChatProvider;
  private readonly ask: ApprovalAsker;
  private readonly emit: (event: AgentEvent) => void;
  private readonly harnessHome: string;
  private readonly readFiles = new Set<string>();
  private readonly todos: TodoItem[];
  private readonly teamPrompt?: () => string;
  private readonly messageTeammate?: (to: string, message: string, signal: AbortSignal) => Promise<ToolResult>;
  private readonly consult: boolean;
  private readonly consultNote?: string;
  private readonly maxSteps: number;
  private agentsFiles: AgentsFile[] | null = null;

  constructor(options: AgentOptions) {
    const session = options.store.getSession(options.sessionId);
    if (!session) throw new Error(`Session not found: ${options.sessionId}`);

    this.provider = options.provider;
    this.store = options.store;
    this.config = options.config;
    this.sessionId = options.sessionId;
    this.cwd = options.cwd;
    this.harnessHome = options.harnessHome;
    this.ask = options.ask;
    this.emit = options.emit;
    this.teamPrompt = options.teamPrompt;
    this.messageTeammate = options.messageTeammate;
    this.consult = Boolean(options.consult);
    this.consultNote = options.consultNote;
    this.maxSteps = Math.max(1, Math.min(options.maxSteps ?? options.config.maxSteps, options.config.maxSteps));
    this.model = session.model;
    this.mode = session.mode;
    this.todos = [...session.todos];
    this.gate = new PermissionGate({ mode: this.mode, ask: options.ask });
  }

  /** Tools this agent can currently offer the model. */
  private availableTools(): ToolSpec[] {
    if (this.consult) return toolsForNames(CONSULT_TOOL_NAMES);
    const tools = toolsForMode(this.mode);
    if (this.messageTeammate) {
      const teammate = getTool("message_teammate");
      if (teammate) tools.push(teammate);
    }
    return tools;
  }

  // ------------------------------------------------------------ simple state

  setModel(model: string): void {
    this.model = model;
    this.store.updateSession(this.sessionId, { model });
  }

  /**
   * Change mode and remember it on the session. Returns false when the mode
   * was already active. Used by slash commands (by: "user") and after a
   * confirmed switch_mode tool call (by: "agent").
   */
  setMode(mode: Mode, by: "user" | "agent" = "user"): boolean {
    if (mode === this.mode) return false;
    const from = this.mode;
    this.mode = mode;
    this.gate.setMode(mode);
    this.store.updateSession(this.sessionId, { mode });
    this.emit({ type: "mode_change", from, to: mode, by });
    return true;
  }

  getSession(): SessionRow {
    const session = this.store.getSession(this.sessionId);
    if (!session) throw new Error(`Session not found: ${this.sessionId}`);
    return session;
  }

  // ----------------------------------------------------------- mode (tool)

  private async switchMode(target: Mode, reason: string, signal: AbortSignal): Promise<ModeSwitchResult> {
    if (target === this.mode) {
      return { ok: true, message: `Already in ${target.toUpperCase()} mode. Continue.` };
    }
    const confirmed = await this.gate.confirmModeSwitch(this.mode, target, reason, signal);
    if (!confirmed) {
      return {
        ok: false,
        message: `The user did not confirm switching to ${target} mode. Stay in ${this.mode.toUpperCase()} mode and continue accordingly.`,
      };
    }
    this.setMode(target, "agent");
    return {
      ok: true,
      message:
        target === "build"
          ? "Switched to BUILD mode. edit, write and bash are now available. Continue with the user's request; each change will ask for approval."
          : "Switched to PLAN mode. Only read-only tools are available now; do not make changes.",
    };
  }

  // ---------------------------------------------------------------- one turn

  async runTurn(userText: string, signal: AbortSignal): Promise<TurnResult> {
    const startedAt = Date.now();
    const turnId = randomUUID();
    const totalUsage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let lastRoutedVia: string | null = null;
    let lastModel = this.model;
    let steps = 0;
    let contextDropped = false;
    let droppedNoticeShown = false;

    const existingCount = this.store.getMessageCount(this.sessionId);
    this.store.addMessage(this.sessionId, { role: "user", content: userText });
    if (existingCount === 0) {
      this.store.updateSession(this.sessionId, { title: titleFromText(userText) });
    }

    if (this.agentsFiles === null) {
      try {
        this.agentsFiles = await loadAgentsFiles(this.cwd, this.harnessHome);
      } catch {
        this.agentsFiles = [];
      }
    }

    const ctx: ToolContext = {
      cwd: this.cwd,
      config: this.config,
      signal,
      readFiles: this.readFiles,
      todos: this.todos,
      getMode: () => this.mode,
      switchMode: (target, reason) => this.switchMode(target, reason, signal),
      snapshotFile: (abs) => this.snapshotFile(abs, turnId),
      ...(this.messageTeammate && !this.consult
        ? { messageTeammate: (to: string, message: string) => this.messageTeammate!(to, message, signal) }
        : {}),
    };

    const finish = (reason: TurnEndReason): TurnResult => {
      const result: TurnResult = {
        reason,
        steps,
        durationMs: Date.now() - startedAt,
        usage: totalUsage,
        routedVia: lastRoutedVia,
        model: lastModel,
        contextDropped,
      };
      this.emit({ type: "turn_end", result });
      return result;
    };

    for (let step = 1; step <= this.maxSteps; step++) {
      if (signal.aborted) return finish("aborted");
      steps = step;
      this.emit({ type: "step_start", step });

      const session = this.getSession();
      const systemPrompt = this.buildPrompt(session);
      const stored = this.store.getMessages(this.sessionId, session.summaryUpto);
      const context = buildModelContext({
        systemPrompt,
        messages: stored,
        budgetTokens: this.config.contextTokens,
        maxToolResultChars: this.config.maxToolResultChars,
      });

      if (context.droppedMessages) {
        contextDropped = true;
        if (!droppedNoticeShown) {
          droppedNoticeShown = true;
          this.emit({
            type: "notice",
            level: "warn",
            message:
              `Older messages did not fit in the context budget (~${this.config.contextTokens} tokens) and were left out of this request. ` +
              "Run /compact to turn them into a summary, or raise contextTokens in ~/.harness/config.json.",
          });
        }
      }

      let reply;
      try {
        reply = await this.provider.streamChat({
          model: this.model,
          messages: context.messages,
          tools: toolDefinitionsForTools(this.availableTools()),
          temperature: this.config.temperature,
          signal,
          onText: (text) => this.emit({ type: "text_delta", text }),
          onReasoning: (text) => this.emit({ type: "reasoning_delta", text }),
        });
      } catch (error) {
        if (error instanceof GatewayError && error.kind === "aborted") {
          this.emit({ type: "text_end" });
          return finish("aborted");
        }
        throw error;
      }

      this.emit({ type: "text_end" });

      lastRoutedVia = reply.routedVia ?? lastRoutedVia;
      lastModel = reply.model || lastModel;
      if (reply.usage) {
        totalUsage.promptTokens += reply.usage.promptTokens;
        totalUsage.completionTokens += reply.usage.completionTokens;
        totalUsage.totalTokens += reply.usage.totalTokens;
        this.store.logUsage(this.sessionId, { model: reply.model || this.model, routedVia: reply.routedVia, usage: reply.usage });
        this.emit({ type: "usage", model: reply.model || this.model, routedVia: reply.routedVia, usage: reply.usage });
      }

      const assistant = this.store.addMessage(this.sessionId, {
        role: "assistant",
        content: reply.text,
        ...(reply.toolCalls.length > 0 ? { toolCalls: reply.toolCalls } : {}),
        ...(reply.reasoning.length > 0 ? { reasoning: reply.reasoning } : {}),
      });

      if (reply.toolCalls.length === 0) {
        if (reply.finishReason === "length") {
          this.emit({
            type: "notice",
            level: "warn",
            message: "The model hit its output length limit, so its reply may be incomplete. Ask it to continue if needed.",
          });
        }
        return finish("complete");
      }

      // Run the requested tools one at a time, in order.
      for (let index = 0; index < reply.toolCalls.length; index++) {
        const call = reply.toolCalls[index];
        if (signal.aborted) {
          this.skipRemainingCalls(reply.toolCalls.slice(index), assistant.id, turnId);
          return finish("aborted");
        }

        const result = await this.runToolCall(call, assistant.id, turnId, ctx, signal);
        this.store.addMessage(this.sessionId, {
          role: "tool",
          content: result.content,
          toolCallId: call.id,
          toolName: call.name,
        });

        if (signal.aborted) {
          if (index + 1 < reply.toolCalls.length) {
            this.skipRemainingCalls(reply.toolCalls.slice(index + 1), assistant.id, turnId);
          }
          return finish("aborted");
        }
      }
    }

    this.emit({
      type: "notice",
      level: "warn",
      message:
        `Reached the step limit (${this.maxSteps} model calls) for this turn. ` +
        'Type "continue" to let the agent keep going, or raise maxSteps in ~/.harness/config.json.',
    });
    return finish("step_limit");
  }

  // ------------------------------------------------------------ tool calls

  private async runToolCall(call: ToolCall, assistantMessageId: number, turnId: string, ctx: ToolContext, signal: AbortSignal): Promise<ToolResult> {
    const title = describeToolCall(call.name, call.arguments);
    this.emit({ type: "tool_start", call, title });

    const auditId = this.store.recordToolCall({
      sessionId: this.sessionId,
      messageId: assistantMessageId,
      turnId,
      name: call.name,
      arguments: call.arguments.slice(0, 20_000),
      status: "pending",
    });

    const finishWith = (result: ToolResult, status: ToolCallStatus): ToolResult => {
      this.store.updateToolCall(auditId, status, result.content.slice(0, 1000));
      this.emit({
        type: "tool_end",
        call,
        name: call.name,
        ok: result.ok,
        summary: result.summary ?? (result.ok ? "done" : oneLine(result.content, 140)),
        content: result.content,
      });
      return result;
    };

    const tool = getTool(call.name);
    if (!tool) {
      return finishWith(
        {
          ok: false,
          content: `Unknown tool "${call.name}". Available tools: ${this.availableTools()
            .map((item) => item.name)
            .join(", ")}.`,
        },
        "error",
      );
    }

    if (!this.availableTools().some((item) => item.name === tool.name)) {
      if (this.consult) {
        return finishWith(
          {
            ok: false,
            content:
              "This is a read-only Team line consultation. Only read, glob and grep are available — " +
              "you cannot change files or run commands. Reply with what you found.",
          },
          "blocked",
        );
      }
      if (tool.name === "message_teammate") {
        return finishWith(
          { ok: false, content: "The Team line is not available in this Harness session." },
          "blocked",
        );
      }
      return finishWith(
        {
          ok: false,
          content: `The ${tool.name} tool is not available in ${this.mode.toUpperCase()} mode. Only ${this.availableTools()
            .map((item) => item.name)
            .join(", ")} can be used right now. Stay within the allowed tools, or call switch_mode when the user asks to change modes.`,
        },
        "blocked",
      );
    }

    const parsed = parseToolArguments(call.arguments);
    if (!parsed.ok) return finishWith({ ok: false, content: parsed.error }, "error");

    const validated = validateToolArguments(tool, parsed.args);
    if (!validated.ok) return finishWith({ ok: false, content: validated.error }, "error");
    const args = validated.args;

    // For tools that change things, build the preview first. This also runs
    // their pre-checks (path jail, read-before-edit, file exists) so an
    // impossible call fails immediately without bothering the user.
    let preview: string | undefined;
    if (tool.access === "write" || tool.access === "exec") {
      try {
        preview = await tool.preview?.(args, ctx);
      } catch (error) {
        if (error instanceof ToolError || error instanceof PathError) {
          return finishWith({ ok: false, content: error.message }, "blocked");
        }
        return finishWith({ ok: false, content: `Could not prepare ${tool.name}: ${messageOf(error)}` }, "error");
      }
      if (signal.aborted) {
        return finishWith({ ok: false, content: "Stopped by the user before this tool ran." }, "blocked");
      }
    }

    const decision = await this.gate.authorize({ name: tool.name, access: tool.access, title, preview }, signal);
    if (decision === "deny") {
      return finishWith(
        {
          ok: false,
          content: signal.aborted
            ? "The user stopped the turn before this action ran. Do not retry it."
            : "The user denied this action. Do not retry the same call; ask the user how they want to proceed or choose a different approach.",
        },
        "denied",
      );
    }
    this.store.updateToolCall(auditId, "allowed");

    let result: ToolResult;
    try {
      result = await tool.execute(args, ctx);
    } catch (error) {
      result = {
        ok: false,
        content: error instanceof ToolError || error instanceof PathError ? error.message : `${tool.name} failed: ${messageOf(error)}`,
      };
    }

    if (tool.name === "todowrite" && result.ok) {
      this.store.updateSession(this.sessionId, { todos: this.todos });
    }
    return finishWith(result, result.ok ? "ok" : "error");
  }

  /** Give un-run tool calls a placeholder reply so the transcript stays valid. */
  private skipRemainingCalls(calls: ToolCall[], assistantMessageId: number, turnId: string): void {
    for (const call of calls) {
      const content = "[Skipped: the user stopped the turn before this tool ran.]";
      try {
        const auditId = this.store.recordToolCall({
          sessionId: this.sessionId,
          messageId: assistantMessageId,
          turnId,
          name: call.name,
          arguments: call.arguments.slice(0, 20_000),
          status: "blocked",
        });
        this.store.updateToolCall(auditId, "blocked", content);
      } catch {
        // audit logging must never break the abort path
      }
      this.store.addMessage(this.sessionId, { role: "tool", content, toolCallId: call.id, toolName: call.name });
    }
  }

  // -------------------------------------------------------------- snapshots

  private async snapshotFile(abs: string, turnId: string): Promise<void> {
    let existed = false;
    let beforeData: string | null = null;
    try {
      const info = await stat(abs);
      if (info.isFile()) {
        if (info.size > MAX_SNAPSHOT_BYTES) {
          throw new Error(`file is too large to snapshot safely (${formatBytes(info.size)})`);
        }
        beforeData = (await readFile(abs)).toString("base64");
        existed = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.store.addSnapshot({ sessionId: this.sessionId, turnId, path: abs, existed, beforeData });
  }

  // -------------------------------------------------------- compact / undo

  async compact(signal?: AbortSignal): Promise<CompactResult> {
    return compactConversation({
      provider: this.provider,
      store: this.store,
      config: this.config,
      sessionId: this.sessionId,
      model: this.model,
      signal,
    });
  }

  async undo(): Promise<UndoResult | null> {
    return undoLastTurn(this.store, this.sessionId);
  }

  // ----------------------------------------------------------------- prompt

  private buildPrompt(session: SessionRow): string {
    const base = buildSystemPrompt({
      cwd: this.cwd,
      mode: this.consult ? "plan" : this.mode,
      model: this.model,
      config: this.config,
      todos: this.consult ? [] : session.todos,
      agentsFiles: this.agentsFiles ?? [],
    });
    const extras: string[] = [base];
    if (this.consult) {
      extras.push(
        [
          "## Team line consultation (read-only)",
          this.consultNote ?? "Another teammate is asking for your help through the Team line.",
          "You can inspect the project with read, glob and grep only — you cannot edit files, run commands or message anyone else. " +
            "When you are ready, reply directly with a clear, concise answer; your reply is sent back to the teammate as a tool result.",
        ].join("\n"),
      );
    } else if (this.teamPrompt) {
      try {
        const section = this.teamPrompt().trim();
        if (section.length > 0) extras.push(section);
      } catch {
        // A prompt hint must never break a turn.
      }
    }
    if (session.summary && session.summary.trim().length > 0) {
      extras.push(
        "## Summary of earlier conversation\n" +
          "(Older messages were compacted into this summary. The messages that follow continue after it.)\n" +
          session.summary.trim(),
      );
    }
    return extras.join("\n\n");
  }
}

/** A short human description of a tool call, e.g. "edit src/app.ts". */
export function describeToolCall(name: string, rawArguments: string): string {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch {
    // unparseable arguments: fall back to the bare tool name
  }
  const str = (key: string): string => (typeof args[key] === "string" ? (args[key] as string) : "");
  switch (name) {
    case "read":
    case "edit":
    case "write": {
      const filePath = str("filePath");
      return filePath ? `${name} ${filePath}` : name;
    }
    case "glob": {
      const pattern = str("pattern");
      const where = str("path");
      return pattern ? `glob ${pattern}${where ? ` in ${where}` : ""}` : "glob";
    }
    case "grep": {
      const pattern = str("pattern");
      const include = str("include");
      return pattern ? `grep /${oneLine(pattern, 60)}/${include ? ` in ${include}` : ""}` : "grep";
    }
    case "bash": {
      const command = str("command");
      return command ? `bash ${oneLine(command, 90)}` : "bash";
    }
    case "todowrite": {
      const count = Array.isArray(args.todos) ? args.todos.length : 0;
      return `update todo list (${count} item${count === 1 ? "" : "s"})`;
    }
    case "switch_mode": {
      const mode = str("mode");
      return mode ? `switch to ${mode} mode` : "switch mode";
    }
    case "message_teammate": {
      const to = str("to");
      return to ? `message ${oneLine(to, 40)}` : "message teammate";
    }
    default:
      return name;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
