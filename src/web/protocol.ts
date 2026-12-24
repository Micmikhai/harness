/* ==========================================================================
   WEB PROTOCOL  (src/web/protocol.ts)
   The JSON shapes the local web UI and its server exchange. Keeping them in
   one file makes it easy to see exactly what the browser is allowed to know.

   Two hard rules:
   - The API key NEVER appears in any of these objects (only a masked hint).
   - Everything in `entries` and the live event payloads is plain data; the
     browser builds DOM nodes with textContent rather than inserting HTML.
   ========================================================================== */

import type { TurnResult } from "../agent/events.ts";
import type { ApprovalRequest } from "../tools/types.ts";
import type { Mode, TodoItem, Usage } from "../types.ts";

/** How a tool call ended, as shown by the little status mark on its card. */
export type UiToolStatus = "pending" | "running" | "awaiting" | "allowed" | "ok" | "error" | "denied" | "blocked";

export interface UiTool {
  id: string;
  name: string;
  /** Short human label such as "edit src/app.ts". */
  title: string;
  /** Raw JSON arguments sent by the model (clipped for display). */
  arguments: string;
  status: UiToolStatus;
  /** One-line result note shown on the collapsed card. */
  summary?: string;
  /** Full tool output (clipped) for the expanded view. */
  content?: string;
  /** Diff or shell command waiting for approval. */
  preview?: string;
  /** The question shown while waiting for approval, e.g. "Allow edit?". */
  question?: string;
}

export interface UiUserEntry {
  kind: "user";
  id: number | string;
  text: string;
  at: number;
}

export interface UiAssistantEntry {
  kind: "assistant";
  id: number | string;
  text: string;
  reasoning?: string;
  tools: UiTool[];
  at: number;
}

export type UiEntry = UiUserEntry | UiAssistantEntry;

export interface UiSessionSummary {
  id: string;
  title: string;
  mode: Mode;
  updatedAt: number;
}

export interface UiSessionInfo {
  id: string;
  title: string;
  cwd: string;
  mode: Mode;
  model: string;
  todos: TodoItem[];
  summaryActive: boolean;
  createdAt: number;
  updatedAt: number;
  usage: Usage;
  messageCount: number;
  undoable: boolean;
}

export interface UiConfigInfo {
  baseUrl: string;
  model: string;
  /** Masked API key such as "sk-1…abcd". The full key is never sent. */
  apiKeyHint: string;
  harnessHome: string;
  cwd: string;
  maxSteps: number;
  contextTokens: number;
}

export interface UiPendingApproval {
  id: string;
  request: ApprovalRequest;
}

export interface UiNotice {
  level: "info" | "warn" | "error";
  message: string;
  at: number;
}

export interface UiLiveState {
  running: boolean;
  compacting: boolean;
  /** True while a Team line message is being answered by another teammate's model. */
  teamBusy: boolean;
  pendingApproval: UiPendingApproval | null;
  /** Messages produced by the loop for this turn (warnings, step limit, ...). */
  notices: UiNotice[];
  /** A turn-level failure such as "FreeLLMAPI is offline". */
  error: string | null;
  /** How the most recent turn ended, for the little footer line. */
  lastTurn: TurnResult | null;
}

export interface UiStatePayload {
  version: string;
  configured: boolean;
  cwd: string;
  folderName: string;
  harnessHome: string;
  /** Why loading the config failed, shown on the setup screen. */
  setupError?: string;
  configInfo?: UiConfigInfo;
  session: UiSessionInfo | null;
  sessions: UiSessionSummary[];
  entries: UiEntry[];
  live: UiLiveState;
  /** Explicit, specific model assignments keyed by session id (unlocks the Team line). */
  teamAssignments: Record<string, string>;
  /** Recent teammate-to-teammate messages, newest first. */
  teamMessages: UiTeamMessage[];
}

/** One completed exchange over the Team line between two teammates' models. */
export interface UiTeamMessage {
  id: number;
  fromId: string;
  fromName: string;
  fromModel: string;
  toId: string;
  toName: string;
  toModel: string;
  text: string;
  reply: string;
  at: number;
}

export interface UiModel {
  id: string;
  ready: boolean;
  router: boolean;
  contextLength?: number;
  provider?: string;
  /** Friendly name from the gateway, e.g. "Qwen3.8 Flash Next". */
  name?: string;
}

/** What the setup screen learns about a gateway running on this computer. */
export interface UiGatewayDetection {
  found: boolean;
  baseUrl: string | null;
  kind: "freellmapi" | "openai-compatible" | null;
  needsKey: boolean;
  keyAvailable: boolean;
  local: boolean;
}

export interface UiApprovalAnswer {
  id: string;
  decision: "allow" | "always" | "deny";
}
