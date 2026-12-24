/* ==========================================================================
   TOOL TYPES  (src/tools/types.ts)
   The contract every tool follows.

   A tool has:
   - name / description / schema : what the model sees
   - access                      : "read" (auto), "write"/"exec" (asks first),
                                   "none" (bookkeeping, nothing touches disk)
   - planAllowed                 : whether Plan mode may use it at all
   - preview()                   : optional text for the approval prompt
                                   (a diff, a shell command, ...)
   - execute()                   : does the work and returns text for the model

   Tools never print to the terminal and never ask questions themselves.
   They receive a ToolContext from the agent loop for anything they need.
   ========================================================================== */

import type { z } from "zod";
import type { HarnessConfig } from "../config.ts";
import type { Mode, TodoItem } from "../types.ts";

export type ToolAccess = "read" | "write" | "exec" | "none";

export interface ToolResult {
  ok: boolean;
  /** Text that is saved as the "tool" message and shown to the model. */
  content: string;
  /** Short note for the terminal UI, e.g. "read 120 lines". */
  summary?: string;
}

/** A problem the user/model should read and act on, not a crash. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ModeSwitchResult {
  ok: boolean;
  message: string;
}

export interface ToolContext {
  /** Real, absolute path of the project folder. Every path must stay inside it. */
  cwd: string;
  config: HarnessConfig;
  /** Aborted when the user presses Ctrl+C during a turn. */
  signal: AbortSignal;
  /** Absolute paths of files the model has read with the read tool. */
  readFiles: Set<string>;
  /** The current todo list (persisted on the session). */
  todos: TodoItem[];
  getMode(): Mode;
  /** Ask the user (if needed) and switch modes. Implemented by the loop. */
  switchMode(target: Mode, reason: string): Promise<ModeSwitchResult>;
  /** Save a file's current bytes before it is changed, so /undo can restore it. */
  snapshotFile(absPath: string): Promise<void>;
  /** Team line: send text to another teammate's model and return its reply. */
  messageTeammate?(to: string, message: string): Promise<ToolResult>;
}

export interface ToolSpec<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  access: ToolAccess;
  planAllowed: boolean;
  preview?(args: z.infer<S>, ctx: ToolContext): Promise<string | undefined> | string | undefined;
  execute(args: z.infer<S>, ctx: ToolContext): Promise<ToolResult>;
}

export interface ApprovalRequest {
  kind: "tool" | "mode";
  /** For tool approvals: the tool's name. */
  toolName?: string;
  /** Short heading, e.g. "edit src/app.ts". */
  title: string;
  /** Extra detail shown before the question: diff or shell command. */
  preview?: string;
  /** The yes/no question shown to the user. */
  question: string;
}

export type ApprovalDecision = "allow" | "always" | "deny";

/** The UI supplies this function; the agent loop calls it when it needs a yes/no. */
export type ApprovalAsker = (request: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalDecision>;
