/* ==========================================================================
   SHARED TYPES  (src/types.ts)
   TypeScript shapes that more than one part of the app needs to agree on:
   - Mode          : "plan" (look only) or "build" (change files, run commands)
   - ToolCall      : one tool request from the model (name + JSON arguments)
   - ChatMessage   : one message in the shape our agent loop passes around
   - Usage         : token counts reported by the gateway
   Keeping these in one small file stops modules from importing each other
   just to borrow a type.
   ========================================================================== */

export type Mode = "plan" | "build";

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string produced by the model. Validated before use. */
  arguments: string;
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name?: string; content: string };

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** JSON Schema object describing a tool's parameters to the model. */
export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** A single todo item the model keeps to track multi-step work. */
export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}
