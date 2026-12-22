/* ==========================================================================
   AGENT EVENTS  (src/agent/events.ts)
   The agent loop never prints anything itself. Instead it emits small event
   objects through an `emit` callback, and the terminal UI (or a future web
   UI, or a test) decides what to show.

   This keeps the "brain" (loop) separate from the "face" (renderer).
   ========================================================================== */

import type { Mode, ToolCall, Usage } from "../types.ts";

export type TurnEndReason = "complete" | "step_limit" | "aborted";

export interface TurnResult {
  reason: TurnEndReason;
  /** Number of model calls made during this turn. */
  steps: number;
  durationMs: number;
  /** Token totals summed over every model call in this turn. */
  usage: Usage;
  /** x-routed-via from the last model call, if the gateway sent one. */
  routedVia: string | null;
  /** Model name reported by the gateway (may differ from the requested alias). */
  model: string;
  /** True when old messages had to be left out of the prompt to fit. */
  contextDropped: boolean;
}

export type AgentEvent =
  /** A new model call is about to start (step 1 = first call of the turn). */
  | { type: "step_start"; step: number }
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  /** Text streaming for this model call finished; safe to start a new line. */
  | { type: "text_end" }
  /** The model asked for a tool; shown before approval/execution. */
  | { type: "tool_start"; call: ToolCall; title: string }
  | { type: "tool_end"; call: ToolCall; name: string; ok: boolean; summary: string; content: string }
  | { type: "mode_change"; from: Mode; to: Mode; by: "user" | "agent" }
  | { type: "usage"; model: string; routedVia: string | null; usage: Usage }
  | { type: "notice"; level: "info" | "warn" | "error"; message: string }
  | { type: "turn_end"; result: TurnResult };
