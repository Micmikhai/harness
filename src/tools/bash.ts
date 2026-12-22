/* ==========================================================================
   BASH TOOL  (src/tools/bash.ts)
   Runs a shell command for the model and returns its output and exit code.

   Details that matter on a real machine:
   - Shell choice: "auto" uses PowerShell on Windows (PowerShell 7 "pwsh" if
     installed, otherwise Windows PowerShell 5.1) and bash/sh on macOS/Linux.
     The config field "shell" can force cmd, powershell, pwsh, bash or sh.
   - Timeout (default 120s, max 10 min): the whole process tree is killed.
   - Ctrl+C: the same process-tree kill happens immediately.
   - Output is combined (stdout + stderr), stripped of colour codes, capped
     so a runaway build log cannot flood the model, and returned with the
     exit code.
   - The harness's own FREELLMAPI_API_KEY is removed from the child's
     environment so project scripts cannot accidentally print it.
   ========================================================================== */

import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { HarnessConfig } from "../config.ts";
import { PathError, resolveInJail } from "./paths.ts";
import { ToolError, type ToolContext, type ToolResult, type ToolSpec } from "./types.ts";
import { formatDuration, stripControl, truncateMiddle } from "../util/text.ts";

const MAX_RESULT_CHARS = 30_000;
const HEAD_LIMIT = 100_000;
const TAIL_LIMIT = 200_000;

export type ShellName = "powershell" | "pwsh" | "cmd" | "bash" | "sh";

export interface ShellChoice {
  shell: ShellName;
  /** Executable to start (e.g. "powershell.exe", "bash"). */
  command: string;
}

/** Look for an executable on PATH without launching a shell. */
export function findOnPath(exe: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathValue.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    try {
      if (existsSync(path.join(dir, exe))) return true;
    } catch {
      // malformed PATH entry: skip
    }
  }
  return false;
}

/** Decide which shell a command should run in. */
export function detectShell(
  config: Pick<HarnessConfig, "shell">,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ShellChoice {
  const wanted = config.shell;
  if (platform === "win32") {
    if (wanted === "cmd") return { shell: "cmd", command: env.ComSpec ?? "cmd.exe" };
    if (wanted === "powershell") return { shell: "powershell", command: "powershell.exe" };
    if (wanted === "pwsh") return { shell: "pwsh", command: "pwsh.exe" };
    if (wanted === "bash") return { shell: "bash", command: "bash.exe" };
    if (wanted === "sh") return { shell: "sh", command: "sh.exe" };
    if (findOnPath("pwsh.exe", env)) return { shell: "pwsh", command: "pwsh.exe" };
    return { shell: "powershell", command: "powershell.exe" };
  }
  if (wanted === "pwsh") return { shell: "pwsh", command: "pwsh" };
  if (wanted === "powershell") return { shell: "powershell", command: "powershell" };
  if (wanted === "cmd") return { shell: "cmd", command: "cmd.exe" };
  if (wanted === "sh") return { shell: "sh", command: "sh" };
  if (wanted === "bash") return { shell: "bash", command: "bash" };
  return { shell: "bash", command: findOnPath("bash", env) ? "bash" : "sh" };
}

interface Invocation {
  args: string[];
  /** True when Node should run the command through cmd.exe via shell: true. */
  useShell?: boolean;
}

export function buildInvocation(choice: ShellChoice, command: string): Invocation {
  switch (choice.shell) {
    case "powershell":
    case "pwsh": {
      // Three things are wrapped around the user's command:
      // 1. reset $LASTEXITCODE so a stale value cannot leak into the final check
      // 2. force UTF-8 output and hide the progress bar noise
      // 3. after the command, pass a native command's exit code through, because
      //    Windows PowerShell otherwise reports only 0 or 1
      const prefix =
        "$global:LASTEXITCODE = $null; $ProgressPreference = 'SilentlyContinue'; " +
        "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; ";
      const suffix = "\nif ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }";
      return { args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", prefix + command + suffix] };
    }
    case "cmd":
      return { args: [], useShell: true };
    case "bash":
    case "sh":
    default:
      return { args: ["-c", command] };
  }
}

/** Environment for the child process: everything except the harness API key. */
export function childEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next = { ...env };
  delete next.FREELLMAPI_API_KEY;
  return next;
}

class OutputBuffer {
  private head = "";
  private tail = "";
  private dropped = false;

  push(chunk: string): void {
    if (this.head.length < HEAD_LIMIT) {
      const room = HEAD_LIMIT - this.head.length;
      if (chunk.length <= room) {
        this.head += chunk;
        return;
      }
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    this.tail += chunk;
    if (this.tail.length > TAIL_LIMIT) {
      this.tail = this.tail.slice(this.tail.length - TAIL_LIMIT);
      this.dropped = true;
    }
  }

  text(): string {
    if (this.tail.length === 0) return this.head;
    return this.head + (this.dropped ? "\n… [earlier output dropped] …\n" : "") + this.tail;
  }
}

interface RunResult {
  output: string;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
  durationMs: number;
}

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    // taskkill /T walks the whole process tree, which matters because
    // PowerShell spawns the real program as a child process.
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      // fall through to child.kill below
    }
    try {
      child.kill();
    } catch {
      // already gone
    }
    return;
  }
  // On POSIX the child was started in its own process group (detached: true),
  // so negative pid reaches every process it started.
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

function runCommand(choice: ShellChoice, command: string, cwd: string, timeoutMs: number, signal: AbortSignal): Promise<RunResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const invocation = buildInvocation(choice, command);
    const options: SpawnOptions = {
      cwd,
      env: childEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    };
    if (invocation.useShell) {
      options.shell = true;
    }

    let child: ChildProcess;
    try {
      child = spawn(choice.command, invocation.args, options);
    } catch (error) {
      resolve({
        output: "",
        exitCode: null,
        signalCode: null,
        timedOut: false,
        aborted: false,
        spawnError: (error as Error).message,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const buffer = new OutputBuffer();
    let timedOut = false;
    let aborted = false;
    let spawnError: string | undefined;
    let settled = false;

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => buffer.push(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => buffer.push(chunk));

    const finish = (exitCode: number | null, signalCode: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      signal.removeEventListener("abort", onAbort);
      resolve({
        output: buffer.text(),
        exitCode,
        signalCode,
        timedOut,
        aborted,
        spawnError,
        durationMs: Date.now() - startedAt,
      });
    };

    const onAbort = () => {
      aborted = true;
      killTree(child);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    // If the abort/timeout fired before the process actually started, make
    // sure it is killed as soon as it gets a pid.
    child.on("spawn", () => {
      if (aborted || timedOut) killTree(child);
    });
    child.on("error", (error) => {
      spawnError = error.message;
      finish(null, null);
    });
    child.on("close", (code, closeSignal) => finish(code, closeSignal));
  });
}

const schema = z.object({
  command: z.string().min(1).describe("The shell command to run, written for the shell named in the system prompt."),
  timeout: z.number().int().min(1000).max(600_000).optional().describe("Time limit in milliseconds (default 120000, max 600000)."),
  workdir: z.string().optional().describe("Folder to run the command in, relative to the project folder (default: project root)."),
});

async function resolveWorkdir(args: z.infer<typeof schema>, ctx: ToolContext): Promise<{ abs: string; label: string }> {
  if (!args.workdir) return { abs: ctx.cwd, label: "" };
  const resolved = resolveInJail(ctx.cwd, args.workdir);
  try {
    if (!statSync(resolved.abs).isDirectory()) {
      throw new ToolError(`workdir ${resolved.rel} is not a folder.`);
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError(`workdir ${resolved.rel} does not exist.`);
  }
  return { abs: resolved.abs, label: resolved.rel };
}

function shellLabel(choice: ShellChoice): string {
  return choice.shell === "powershell" ? "Windows PowerShell" : choice.shell;
}

export const bashTool: ToolSpec<typeof schema> = {
  name: "bash",
  description:
    "Run a shell command in the project folder and return its combined output and exit code. Each call starts a fresh shell, so 'cd' does not carry over (use workdir instead). Avoid interactive or long-running commands. Use for builds, tests, git, package installs and other terminal work.",
  schema,
  access: "exec",
  planAllowed: false,

  async preview(args, ctx) {
    const cwd = await resolveWorkdir(args, ctx);
    const label = shellLabel(detectShell(ctx.config));
    return `$ ${args.command}${cwd.label ? `\n(in ${cwd.label}/, ${label})` : `\n(${label})`}`;
  },

  async execute(args, ctx): Promise<ToolResult> {
    try {
      const cwd = await resolveWorkdir(args, ctx);
      if (ctx.signal.aborted) return { ok: false, content: "Stopped by user." };

      const timeoutMs = Math.min(args.timeout ?? ctx.config.bashTimeoutMs, 600_000);
      const choice = detectShell(ctx.config);
      const result = await runCommand(choice, args.command, cwd.abs, timeoutMs, ctx.signal);

      const cleaned = stripControl(result.output).replace(/\r\n?/g, "\n");
      let body = cleaned.trim().length > 0 ? cleaned : "(no output)";
      body = truncateMiddle(body.trimEnd(), MAX_RESULT_CHARS);

      const notes: string[] = [];
      if (result.spawnError) notes.push(`[could not start ${choice.command}: ${result.spawnError}]`);
      if (result.timedOut) notes.push(`[command timed out after ${formatDuration(timeoutMs)} and was stopped]`);
      if (result.aborted) notes.push("[command stopped by user]");
      if (!result.timedOut && !result.aborted && !result.spawnError && result.exitCode !== null && result.exitCode !== 0) {
        notes.push(`[exit code: ${result.exitCode}]`);
      }
      if (!result.timedOut && !result.aborted && !result.spawnError && result.exitCode === null && result.signalCode) {
        notes.push(`[killed by signal ${result.signalCode}]`);
      }

      const ok = !result.timedOut && !result.aborted && !result.spawnError && result.exitCode === 0;
      const content = [body, ...notes].join("\n");

      let summary: string;
      if (result.spawnError) summary = `failed to start (${choice.shell})`;
      else if (result.timedOut) summary = `timed out after ${formatDuration(timeoutMs)}`;
      else if (result.aborted) summary = "stopped by user";
      else summary = `exit ${result.exitCode ?? "?"} · ${formatDuration(result.durationMs)}`;

      return { ok, content, summary };
    } catch (error) {
      return { ok: false, content: messageOf(error) };
    }
  },
};

function messageOf(error: unknown): string {
  if (error instanceof ToolError || error instanceof PathError) return error.message;
  if (error instanceof Error) return `Command failed to run: ${error.message}`;
  return String(error);
}
