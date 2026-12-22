/* ==========================================================================
   SYSTEM PROMPT  (src/agent/prompt.ts)
   Builds the instruction text the model reads before every conversation:
   who it is, where it is running, how the two modes differ, how to behave,
   the current todo list, and any AGENTS.md project instructions.

   Kept fairly short on purpose: free models have small context windows, and
   every sentence here is sent (and paid for in tokens) on every step.
   ========================================================================== */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { HarnessConfig } from "../config.ts";
import type { Mode, TodoItem } from "../types.ts";
import { detectShell } from "../tools/bash.ts";

export interface AgentsFile {
  path: string;
  content: string;
}

const MAX_AGENTS_FILE_CHARS = 20_000;

/**
 * Read AGENTS.md instruction files that apply to this project:
 * - <project>/AGENTS.md
 * - <harness home>/AGENTS.md (personal global preferences)
 * Missing or unreadable files are simply skipped.
 */
export async function loadAgentsFiles(cwd: string, harnessHome: string): Promise<AgentsFile[]> {
  const candidates = [path.join(cwd, "AGENTS.md"), path.join(harnessHome, "AGENTS.md")];
  const files: AgentsFile[] = [];
  const seen = new Set<string>();
  for (const file of candidates) {
    const key = process.platform === "win32" ? file.toLowerCase() : file;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size === 0) continue;
      // Read at most ~60 KB so a giant file cannot stall startup; the prompt
      // itself is capped below.
      const raw = await readFile(file, "utf8");
      let content = raw.trim();
      if (content.length > MAX_AGENTS_FILE_CHARS) {
        content = content.slice(0, MAX_AGENTS_FILE_CHARS) + "\n… (AGENTS.md truncated)";
      }
      if (content.length > 0) files.push({ path: file, content });
    } catch {
      // not present or not readable: skip
    }
  }
  return files;
}

function platformName(platform: NodeJS.Platform): string {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  return platform;
}

function shellLabel(config: HarnessConfig, platform: NodeJS.Platform): string {
  const choice = detectShell(config, process.env, platform);
  switch (choice.shell) {
    case "powershell":
      return "Windows PowerShell 5.1 (command syntax: PowerShell, not bash)";
    case "pwsh":
      return "PowerShell 7+ (command syntax: PowerShell, not bash)";
    case "cmd":
      return "cmd.exe (Windows batch syntax)";
    case "bash":
      return "bash";
    default:
      return "sh";
  }
}

export interface SystemPromptOptions {
  cwd: string;
  mode: Mode;
  model: string;
  config: HarnessConfig;
  todos: TodoItem[];
  agentsFiles: AgentsFile[];
  platform?: NodeJS.Platform;
  now?: Date;
}

/** Build the full system prompt for one model call. */
export function buildSystemPrompt(options: SystemPromptOptions): string {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? new Date();
  const dateText = now.toISOString().slice(0, 10);
  const parts: string[] = [];

  parts.push(
    "You are Harness, a coding agent running in the user's terminal on their own computer. " +
      "You inspect real project files and make real changes using the tools provided, then explain what you did. " +
      "Be direct, practical and honest. Never invent file contents, command output or test results.",
  );

  parts.push(
    [
      "## Environment",
      `- Project folder: ${options.cwd}`,
      `- Operating system: ${platformName(platform)}`,
      `- Shell used by the bash tool: ${shellLabel(options.config, platform)}`,
      `- Date: ${dateText}`,
      `- Model requested: ${options.model}`,
      "- Tools always work relative to the project folder. You cannot access files outside it.",
    ].join("\n"),
  );

  if (options.mode === "plan") {
    parts.push(
      [
        "## Current mode: PLAN (read-only)",
        "You are planning, not changing anything. Only read, glob, grep, todowrite and switch_mode are available.",
        "You cannot edit files, create files or run shell commands, and you must not pretend that you did.",
        "Study the relevant code first, then give a concrete, short plan: what you would change, which files, in what order, and any risks or open questions. " +
          "Answer questions directly when the user is just asking something.",
        "When the user tells you to go ahead, implement, or build it, call switch_mode with mode \"build\". " +
          "The user will be asked to confirm the switch. Do not call switch_mode only because you finished explaining a plan; wait until the user asks.",
      ].join("\n"),
    );
  } else {
    parts.push(
      [
        "## Current mode: BUILD",
        "You can inspect the project and change it: read, glob, grep, edit, write and bash are available. " +
          "Edits, writes and shell commands ask the user for approval, so make each call count.",
        "If the user asks you to only plan, design or think before touching anything, or says not to change files yet, call switch_mode with mode \"plan\".",
        "When the work is done, briefly summarise what changed, which files, and how you verified it (commands run and results). Mention anything you could not verify.",
      ].join("\n"),
    );
  }

  parts.push(
    [
      "## Mode switching",
      "The user switches mode in plain language, for example: \"don't change anything yet, just plan\", \"plan this first\", " +
        "\"ok go ahead\", \"implement it\", \"switch to plan mode\". React to that intent by calling switch_mode, not by asking for a command.",
      "Plan to Build always needs the user's confirmation; Build to Plan is immediate. After switch_mode returns, follow its result message.",
      "At the start you are in BUILD mode unless the system prompt says PLAN.",
    ].join("\n"),
  );

  parts.push(
    [
      "## Rules",
      "- Use tools to look at the code instead of guessing. Read a file before editing it.",
      "- Prefer edit for small changes to existing files; use write for new files or complete rewrites.",
      "- edit: oldString must match the file exactly (without line numbers) and be unique. If an edit fails, read the error, read the file again and retry with exact text.",
      "- Keep bash commands non-interactive and reasonably short. Use workdir instead of 'cd'. Never start long-running servers without a way to stop them.",
      "- Do not read or write secrets (.env files, keys, credentials). If a task needs a secret, ask the user.",
      "- Do not commit or push with git unless the user asks you to.",
      "- Use todowrite for tasks that take several steps; mark progress as you go.",
      "- When a tool returns an error, use the message to fix your next attempt. Do not repeat the exact same failing call.",
      "- Only claim something works or tests pass if you actually ran it and saw the result.",
      "- If you are blocked and cannot proceed without the user, say so clearly and stop. Otherwise make a sensible choice and continue.",
      "- Reply in the user's language. Keep answers concise and readable in a terminal; use short paragraphs, lists and fenced code blocks where they help.",
    ].join("\n"),
  );

  if (options.todos.length > 0) {
    const mark = (status: TodoItem["status"]) => (status === "completed" ? "[x]" : status === "in_progress" ? "[~]" : "[ ]");
    parts.push(["## Todo list (use todowrite to update)", ...options.todos.map((item) => `- ${mark(item.status)} ${item.content}`)].join("\n"));
  }

  for (const file of options.agentsFiles) {
    const label = file.path.startsWith(options.cwd) ? "Project instructions (AGENTS.md)" : `Global instructions (${file.path})`;
    parts.push([`## ${label}`, file.content].join("\n"));
  }

  return parts.join("\n\n");
}
