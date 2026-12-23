#!/usr/bin/env node
/* ==========================================================================
   CLI ENTRY POINT  (src/cli.ts)
   The `harness` command. It only parses arguments and wires pieces together;
   the real work lives in the modules it imports.

     harness                 interactive chat in the current folder
     harness -p "message"    one message, print the reply, exit
     harness init            save FreeLLMAPI URL + API key + default model
     harness doctor          check config, database, gateway and default model
     harness models          list ready models from FreeLLMAPI

   Node 26 runs this TypeScript file directly (type stripping); there is no
   build step. The shebang line at the top lets POSIX shells execute it after
   `npm link`.
   ========================================================================== */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Agent } from "./agent/loop.ts";
import { loadAgentsFiles } from "./agent/prompt.ts";
import {
  DEFAULT_BASE_URL,
  configPathFor,
  configSchema,
  databasePathFor,
  errorMessage,
  harnessHome,
  loadConfig,
  saveConfig,
  type HarnessConfig,
} from "./config.ts";
import { Gateway } from "./gateway/client.ts";
import { GatewayError } from "./gateway/errors.ts";
import { openDatabase } from "./session/db.ts";
import { SessionStore } from "./session/store.ts";
import { realProjectRoot } from "./tools/paths.ts";
import type { Mode } from "./types.ts";
import { createApprovalAsker } from "./ui/approval.ts";
import { bold, dim, green, red, yellow } from "./ui/ansi.ts";
import { LineReader } from "./ui/input.ts";
import { Renderer } from "./ui/render.ts";
import { runRepl } from "./ui/repl.ts";
import { terminalSafe } from "./util/text.ts";
import { WebRuntime } from "./web/runtime.ts";
import { startWebServer, type WebServerHandle } from "./web/server.ts";

interface CliValues {
  help?: boolean;
  version?: boolean;
  continue?: boolean;
  model?: string;
  plan?: boolean;
  prompt?: string;
  cwd?: string;
  repl?: boolean;
  "no-open"?: boolean;
  port?: string;
}

// ------------------------------------------------------------------ output

function out(text: string): void {
  process.stdout.write(text);
}

function ok(message: string): void {
  out(`${green("✓")} ${message}\n`);
}

function warn(message: string): void {
  out(`${yellow("!")} ${message}\n`);
}

function fail(message: string): void {
  process.stderr.write(`${red("✗")} ${red(terminalSafe(message))}\n`);
}

function packageVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    if (parsed !== null && typeof parsed === "object") {
      const version = (parsed as { version?: unknown }).version;
      if (typeof version === "string") return version;
    }
  } catch {
    // fall through
  }
  return "0.0.0";
}

function maskKey(key: string): string {
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

function formatContext(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(tokens);
}

// ------------------------------------------------------------------- usage

function printUsage(): void {
  out(
    [
      "",
      `${bold("Harness")} — a personal coding agent powered by FreeLLMAPI`,
      "",
      bold("Usage"),
      "  harness                        open the local web UI in your browser",
      "  harness --repl                 chat in the terminal instead",
      '  harness -p "message"           send one message, print the reply, exit',
      "  harness init                   save the FreeLLMAPI URL, API key and default model",
      "  harness doctor                 check config, database, gateway and default model",
      "  harness models                 list the models FreeLLMAPI can use right now",
      "",
      bold("Options"),
      "  -c, --continue                 resume the most recent session in this folder",
      "  -m, --model <name>             model for this session (auto, auto:coding, or a model id)",
      "      --plan                     start in Plan mode (read-only planning)",
      "  -p, --prompt <text>            run one message and exit (non-interactive)",
      "      --cwd <folder>             work in another folder",
      "      --repl                     use the terminal chat instead of the web UI",
      "      --port <number>            port for the web UI (default: a free port)",
      "      --no-open                  do not open the browser automatically",
      "  -v, --version                  print the version",
      "  -h, --help                     show this help",
      "",
      bold("Web UI"),
      "  Runs on 127.0.0.1 only. The one-time link printed at startup holds a random",
      "  access token; the browser keeps it in a private cookie. The API key is never sent.",
      "",
      bold("Modes"),
      "  Build  can read, edit, write and run commands; every change asks for approval.",
      '  Plan   can only read and search. Say "plan this first" or use /plan; say',
      '         "go ahead" (or /build) to switch back. Plan → Build asks to confirm.',
      "",
      bold("Configuration"),
      "  Saved in ~/.harness/config.json (change the folder with HARNESS_HOME).",
      "  Environment overrides: FREELLMAPI_BASE_URL, FREELLMAPI_API_KEY, HARNESS_MODEL.",
      "",
    ].join("\n"),
  );
}

// ------------------------------------------------------------- shared setup

function resolveProjectCwd(requested?: string): string {
  const target = path.resolve(requested ?? process.cwd());
  let info;
  try {
    info = statSync(target);
  } catch {
    throw new Error(`Project folder does not exist: ${target}`);
  }
  if (!info.isDirectory()) throw new Error(`Not a folder: ${target}`);
  return realProjectRoot(target);
}

/** Apply --model / --plan to a new or resumed session before the Agent is built. */
function prepareSession(
  store: SessionStore,
  input: { cwd: string; config: HarnessConfig; resume: boolean; model?: string; plan?: boolean },
): { sessionId: string; resumed: boolean } {
  const existing = input.resume ? store.latestSessionForCwd(input.cwd) : null;
  if (!existing) {
    const mode: Mode = input.plan ? "plan" : "build";
    const session = store.createSession({ cwd: input.cwd, model: input.model ?? input.config.model, mode });
    return { sessionId: session.id, resumed: false };
  }
  const patch: Partial<{ model: string; mode: Mode }> = {};
  if (input.model && input.model !== existing.model) patch.model = input.model;
  if (input.plan && existing.mode !== "plan") patch.mode = "plan";
  if (Object.keys(patch).length > 0) store.updateSession(existing.id, patch);
  return { sessionId: existing.id, resumed: true };
}

// ---------------------------------------------------------------- repl mode

async function cmdRepl(values: CliValues): Promise<number> {
  let config: HarnessConfig;
  let cwd: string;
  try {
    config = loadConfig();
    cwd = resolveProjectCwd(values.cwd);
  } catch (error) {
    fail(errorMessage(error));
    return 1;
  }

  const home = harnessHome();
  let store: SessionStore;
  try {
    store = new SessionStore(openDatabase(databasePathFor()));
  } catch (error) {
    fail(`Could not open the session database: ${errorMessage(error)}`);
    return 1;
  }

  const reader = new LineReader();
  const renderer = new Renderer();
  const ask = createApprovalAsker({ reader });
  const provider = new Gateway(config);

  try {
    const { sessionId, resumed } = prepareSession(store, {
      cwd,
      config,
      resume: Boolean(values.continue),
      model: values.model,
      plan: values.plan,
    });
    const agent = new Agent({
      provider,
      store,
      config,
      sessionId,
      cwd,
      harnessHome: home,
      ask,
      emit: (event) => renderer.onEvent(event),
    });
    await runRepl({
      agent,
      store,
      config,
      cwd,
      harnessHome: home,
      reader,
      renderer,
      ask,
      provider,
      version: packageVersion(),
      resumed,
    });
    return 0;
  } catch (error) {
    renderer.ensureNewLine();
    fail(errorMessage(error));
    return 1;
  } finally {
    reader.dispose();
    store.close();
  }
}

// ----------------------------------------------------------------- web UI

function parsePort(value: string | undefined): number | null {
  if (value === undefined) return 0;
  if (!/^\d{1,5}$/.test(value)) return null;
  const port = Number(value);
  return port >= 0 && port <= 65535 ? port : null;
}

/** Open the user's real default browser. Failure is fine: the URL is printed. */
function openInBrowser(url: string): void {
  try {
    const platform = process.platform;
    const command = platform === "win32" ? "rundll32.exe" : platform === "darwin" ? "open" : "xdg-open";
    const args = platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {
      // The terminal shows the link; nothing else to do.
    });
    child.unref();
  } catch {
    // The terminal shows the link; nothing else to do.
  }
}

async function cmdUi(values: CliValues): Promise<number> {
  let cwd: string;
  try {
    cwd = resolveProjectCwd(values.cwd);
  } catch (error) {
    fail(errorMessage(error));
    return 1;
  }

  const port = parsePort(values.port);
  if (port === null) {
    fail("--port must be a number between 0 and 65535.");
    return 2;
  }

  const home = harnessHome();
  let store: SessionStore;
  try {
    store = new SessionStore(openDatabase(databasePathFor()));
  } catch (error) {
    fail(`Could not open the session database: ${errorMessage(error)}`);
    return 1;
  }

  const runtime = new WebRuntime({
    store,
    cwd,
    harnessHome: home,
    version: packageVersion(),
    initialModel: values.model,
    initialPlan: Boolean(values.plan),
  });

  let server: WebServerHandle;
  try {
    server = await startWebServer({ runtime, port });
  } catch (error) {
    store.close();
    fail(`Could not start the web UI: ${errorMessage(error)}`);
    return 1;
  }

  out("\n");
  out(`${bold("Harness")} ${dim(`v${packageVersion()}`)} ${dim("· local web UI")}\n\n`);
  out(`  ${dim("folder ")}  ${cwd}\n`);
  out(`  ${dim("open   ")}  ${server.tokenUrl}\n`);
  if (!runtime.isConfigured()) {
    out(`  ${yellow("!")} No config yet: add your FreeLLMAPI details in the browser.\n`);
  }
  out(`\n${dim("Only 127.0.0.1 can reach this server. Press Ctrl+C to stop it.")}\n\n`);

  if (!values["no-open"]) openInBrowser(server.tokenUrl);

  return await new Promise<number>((resolve) => {
    let stopping = false;
    const stop = async (): Promise<void> => {
      if (stopping) return;
      stopping = true;
      runtime.dispose();
      await server.close();
      store.close();
      resolve(0);
    };
    process.once("SIGINT", () => {
      void stop();
    });
    process.once("SIGTERM", () => {
      void stop();
    });
  });
}

// ------------------------------------------------------------- one-shot mode

async function cmdOneShot(prompt: string, values: CliValues): Promise<number> {
  const text = prompt.trim();
  if (text.length === 0) {
    fail("--prompt needs a non-empty message.");
    return 2;
  }

  let config: HarnessConfig;
  let cwd: string;
  try {
    config = loadConfig();
    cwd = resolveProjectCwd(values.cwd);
  } catch (error) {
    fail(errorMessage(error));
    return 1;
  }

  let store: SessionStore;
  try {
    store = new SessionStore(openDatabase(databasePathFor()));
  } catch (error) {
    fail(`Could not open the session database: ${errorMessage(error)}`);
    return 1;
  }

  const reader = new LineReader();
  const renderer = new Renderer();
  const ask = createApprovalAsker({ reader });
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.on("SIGINT", onSigint);

  try {
    const provider = new Gateway(config);
    const { sessionId } = prepareSession(store, {
      cwd,
      config,
      resume: Boolean(values.continue),
      model: values.model,
      plan: values.plan,
    });
    const agent = new Agent({
      provider,
      store,
      config,
      sessionId,
      cwd,
      harnessHome: harnessHome(),
      ask,
      emit: (event) => renderer.onEvent(event),
    });
    const result = await agent.runTurn(text, controller.signal);
    return result.reason === "aborted" ? 130 : 0;
  } catch (error) {
    renderer.ensureNewLine();
    fail(errorMessage(error));
    return 1;
  } finally {
    process.removeListener("SIGINT", onSigint);
    reader.dispose();
    store.close();
  }
}

// --------------------------------------------------------------------- init

async function promptWithDefault(reader: LineReader, label: string, current: string): Promise<string | null> {
  const answer = await reader.ask(`${bold(label)} ${dim(`[${current}]`)}${dim(": ")}`);
  if (answer === null) return null;
  const trimmed = answer.trim();
  return trimmed.length > 0 ? trimmed : current;
}

async function cmdInit(): Promise<number> {
  const env = process.env;
  const home = harnessHome(env);
  const file = path.join(home, "config.json");
  const reader = new LineReader();

  out(`\n${bold("Harness setup")}\n${dim(`Settings are saved to ${file}`)}\n\n`);

  let existing: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
        out(dim("Existing config found. Press Enter to keep a value.") + "\n\n");
      }
    } catch {
      warn("The existing config could not be read and will be replaced.");
    }
  }

  const currentBase = typeof existing.baseUrl === "string" ? existing.baseUrl : DEFAULT_BASE_URL;
  const currentModel = typeof existing.model === "string" ? existing.model : "auto";
  const currentKey = typeof existing.apiKey === "string" ? existing.apiKey : "";

  const baseUrl = await promptWithDefault(reader, "FreeLLMAPI base URL", currentBase);
  if (baseUrl === null) {
    reader.dispose();
    return 1;
  }

  let apiKey = "";
  for (;;) {
    const hint = currentKey ? ` ${dim(`[Enter keeps ${maskKey(currentKey)}]`)}` : "";
    const answer = await reader.ask(`${bold("FreeLLMAPI API key")}${hint}${dim(": ")}`);
    if (answer === null) {
      reader.dispose();
      return 1;
    }
    const trimmed = answer.trim();
    if (trimmed.length > 0) {
      apiKey = trimmed;
      break;
    }
    if (currentKey) {
      apiKey = currentKey;
      break;
    }
    out(`${yellow("!")} An API key is required. Copy the unified key from the FreeLLMAPI dashboard.\n`);
  }

  const model = await promptWithDefault(reader, "Default model", currentModel);
  reader.dispose();
  if (model === null) return 1;

  const parsed = configSchema.safeParse({ ...existing, baseUrl, apiKey, model });
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ");
    fail(`Those values are not valid: ${details}`);
    return 1;
  }
  const config = parsed.data;

  let saved: string;
  try {
    saved = saveConfig(config, { env });
  } catch (error) {
    fail(`Could not save the config: ${errorMessage(error)}`);
    return 1;
  }
  ok(`Config saved to ${saved}`);

  // Make sure the database folder and schema can be created.
  try {
    openDatabase(databasePathFor({ env })).close();
    ok(`Session database ready at ${databasePathFor({ env })}`);
  } catch (error) {
    warn(`Could not create the session database yet: ${errorMessage(error)}`);
  }

  // Try the gateway once, but do not fail setup when it is offline.
  out(dim("Testing the connection…") + "\n");
  try {
    const models = await new Gateway(config).listModels();
    const ready = models.filter((item) => item.ready).length;
    ok(`FreeLLMAPI is reachable: ${ready} model${ready === 1 ? "" : "s"} ready.`);
  } catch (error) {
    warn(`Could not reach FreeLLMAPI yet: ${terminalSafe(errorMessage(error))}`);
    out(dim('  Start FreeLLMAPI, then run "harness doctor" to check again.') + "\n");
  }

  if (env.FREELLMAPI_API_KEY) warn("FREELLMAPI_API_KEY is set in your environment and overrides the saved key.");
  if (env.FREELLMAPI_BASE_URL) warn("FREELLMAPI_BASE_URL is set in your environment and overrides the saved base URL.");
  if (env.HARNESS_MODEL) warn("HARNESS_MODEL is set in your environment and overrides the saved default model.");

  out(`\nNext: open a project folder, run ${bold("harness")}, and describe what you need.\n\n`);
  return 0;
}

// ------------------------------------------------------------------- doctor

async function cmdDoctor(): Promise<number> {
  let failures = 0;
  const pass = (label: string, detail: string) => out(`${green("✓")} ${bold(label)}${detail ? `  ${dim(detail)}` : ""}\n`);
  const failed = (label: string, detail: string) => {
    failures++;
    out(`${red("✗")} ${bold(label)}${detail ? `  ${dim(detail)}` : ""}\n`);
  };

  out(`\n${bold("Harness doctor")}\n\n`);

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor >= 24) pass("Node.js", `${process.versions.node}`);
  else failed("Node.js", `${process.versions.node} — version 24 or newer is required (it runs TypeScript directly)`);

  let config: HarnessConfig | null = null;
  const configFile = configPathFor();
  try {
    config = loadConfig();
    const overrides = ["FREELLMAPI_API_KEY", "FREELLMAPI_BASE_URL", "HARNESS_MODEL"].filter((key) => process.env[key]);
    pass("Config", `${configFile}${overrides.length > 0 ? ` (env overrides: ${overrides.join(", ")})` : ""}`);
  } catch (error) {
    failed("Config", errorMessage(error));
  }
  if (!config) {
    out(`\n${red(`${failures} check${failures === 1 ? "" : "s"} failed.`)}\n\n`);
    return 1;
  }

  out(`  ${dim("base URL ")} ${config.baseUrl}\n`);
  out(`  ${dim("api key  ")} ${maskKey(config.apiKey)}\n`);
  out(`  ${dim("model    ")} ${config.model}\n\n`);

  try {
    const dbPath = databasePathFor();
    const store = new SessionStore(openDatabase(dbPath));
    const sessions = store.listSessions(1000).length;
    store.close();
    pass("Database", `${dbPath} (${sessions} session${sessions === 1 ? "" : "s"})`);
  } catch (error) {
    failed("Database", errorMessage(error));
  }

  const gateway = new Gateway(config);
  try {
    const models = await gateway.listModels();
    const ready = models.filter((item) => item.ready);
    const routers = ready.filter((item) => item.router).map((item) => item.id);
    if (ready.length === 0) {
      failed("Gateway", `${config.baseUrl} is reachable, but no model is ready`);
      out(`  ${yellow("Add provider keys in the FreeLLMAPI dashboard, then check again.")}\n`);
    } else {
      pass("Gateway", `${config.baseUrl} · ${ready.length} ready model${ready.length === 1 ? "" : "s"}${routers.length > 0 ? ` · routers: ${routers.join(", ")}` : ""}`);
      const wanted = config.model;
      const isRouterAlias = wanted === "auto" || wanted === "fusion" || wanted.startsWith("auto:");
      const found = models.find((item) => item.id === wanted);
      if (isRouterAlias) {
        if (found && !found.ready) failed("Default model", `${wanted} is listed but not ready`);
        else pass("Default model", `${wanted}${found ? "" : " (router alias)"}`);
      } else if (!found) {
        warn(`Default model "${wanted}" was not found in /models. Pick another with "harness models" and "harness init", or per run with "harness --model <name>".`);
      } else if (!found.ready) {
        failed("Default model", `${wanted} is listed but not ready right now`);
      } else {
        pass("Default model", `${wanted} is ready`);
      }
    }
  } catch (error) {
    failures++;
    out(`${red("✗")} ${bold("Gateway")}  ${dim(config.baseUrl)}\n`);
    out(`  ${red(terminalSafe(errorMessage(error)))}\n`);
  }

  // A quick look at the folder the user is standing in.
  try {
    const cwd = realProjectRoot(process.cwd());
    const agentsFiles = await loadAgentsFiles(cwd, harnessHome());
    const projectAgents = agentsFiles.find((file) => file.path.toLowerCase().startsWith(cwd.toLowerCase()));
    pass("Project folder", `${cwd}${projectAgents ? " · AGENTS.md found" : ""}`);
  } catch {
    // not important enough to fail the check
  }

  if (failures === 0) {
    out(`\n${green("All checks passed.")}\n\n`);
    return 0;
  }
  out(`\n${red(`${failures} check${failures === 1 ? "" : "s"} failed.`)}\n\n`);
  return 1;
}

// ------------------------------------------------------------------- models

async function cmdModels(): Promise<number> {
  let config: HarnessConfig;
  try {
    config = loadConfig();
  } catch (error) {
    fail(errorMessage(error));
    return 1;
  }

  let models;
  try {
    models = await new Gateway(config).listModels();
  } catch (error) {
    if (error instanceof GatewayError) fail(error.message);
    else fail(errorMessage(error));
    return 1;
  }

  const ready = models.filter((item) => item.ready);
  const notReady = models.length - ready.length;
  if (ready.length === 0) {
    warn("FreeLLMAPI is reachable but reports no ready models. Add provider keys in the FreeLLMAPI dashboard.");
    return 1;
  }

  const routers = ready.filter((item) => item.router);
  const others = ready.filter((item) => !item.router).sort((a, b) => a.id.localeCompare(b.id));
  const ordered = [...routers, ...others];
  const width = Math.min(44, Math.max(...ordered.map((item) => item.id.length), 8));

  out(`\n${bold("Ready models")} ${dim(`(${ready.length})`)}\n\n`);
  for (const model of ordered) {
    const marker = model.id === config.model ? green("●") : " ";
    const meta = [model.contextLength ? `${formatContext(model.contextLength)} ctx` : "", model.provider ?? ""].filter(Boolean).join(" · ");
    const isDefault = model.id === config.model ? `  ${green("← default")}` : "";
    out(`${marker} ${bold(model.id.padEnd(width))}${meta ? `  ${dim(meta)}` : ""}${isDefault}\n`);
  }
  if (notReady > 0) {
    out(dim(`\n${notReady} more model${notReady === 1 ? " is" : "s are"} listed but not ready right now.`) + "\n");
  }
  out(dim('\nUse "harness --model <name>" for one session, /model inside the chat, or "harness init" for the default.') + "\n\n");
  return 0;
}

// --------------------------------------------------------------------- main

async function main(): Promise<number> {
  let values: CliValues;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        continue: { type: "boolean", short: "c" },
        model: { type: "string", short: "m" },
        plan: { type: "boolean" },
        prompt: { type: "string", short: "p" },
        cwd: { type: "string" },
        repl: { type: "boolean" },
        "no-open": { type: "boolean" },
        port: { type: "string" },
      },
    });
    values = parsed.values as CliValues;
    positionals = parsed.positionals;
  } catch (error) {
    fail(errorMessage(error));
    printUsage();
    return 2;
  }

  if (values.version) {
    out(`harness ${packageVersion()}\n`);
    return 0;
  }
  if (values.help) {
    printUsage();
    return 0;
  }

  const command = positionals[0]?.toLowerCase();
  if (command === "help") {
    printUsage();
    return 0;
  }
  if (command === "init") return cmdInit();
  if (command === "doctor") return cmdDoctor();
  if (command === "models") return cmdModels();
  if (command && command !== "ui" && command !== "repl") {
    fail(`Unknown command "${command}".`);
    printUsage();
    return 2;
  }

  if (values.prompt !== undefined) return cmdOneShot(values.prompt, values);
  if (values.repl || command === "repl") return cmdRepl(values);
  return cmdUi(values);
}

const exitCode = await main().catch((error: unknown) => {
  fail(errorMessage(error));
  return 1;
});
process.exitCode = exitCode;
