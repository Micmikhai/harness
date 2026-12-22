/* ==========================================================================
   CONTEXT BUILDER  (src/agent/context.ts)
   The database keeps the full conversation forever. The model, however, has
   a limited context window, so before every model call we build a trimmed
   copy of the transcript that fits the budget.

   Trimming happens in two stages, cheapest loss first:
   1. Old tool outputs are shortened / replaced with a short placeholder.
      (The model can always re-run the tool if it really needs the data.)
   2. Whole old turns are left out, oldest first, always cutting at a user
      message so an assistant's tool_calls never lose their tool replies.

   Nothing here edits the database; it only shapes what the model sees for
   this one call.
   ========================================================================== */

import type { StoredMessage } from "../session/store.ts";
import type { ChatMessage } from "../types.ts";
import { truncateMiddle } from "../util/text.ts";

export const OMITTED_TOOL_OUTPUT = "[Earlier tool output omitted to save context. Re-run the tool if you need this information again.]";

export interface ContextInput {
  /** Complete system prompt (already includes summary and todos). */
  systemPrompt: string;
  messages: StoredMessage[];
  /** Rough token budget for system prompt + transcript. */
  budgetTokens: number;
  /** Tool results longer than this many characters are shortened. */
  maxToolResultChars: number;
}

export interface ContextResult {
  /** Ready-to-send messages: system first, then the trimmed transcript. */
  messages: ChatMessage[];
  estimatedTokens: number;
  /** True when any tool output was shortened or replaced. */
  trimmedToolOutputs: boolean;
  /** True when whole old messages were left out. */
  droppedMessages: boolean;
  /** How many stored messages were left out. */
  droppedCount: number;
}

/** Very cheap token estimate: ~4 characters per token for English/code. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function toChatMessage(stored: StoredMessage): ChatMessage | null {
  if (stored.role === "user") return { role: "user", content: stored.content };
  if (stored.role === "assistant") {
    if ((!stored.toolCalls || stored.toolCalls.length === 0) && stored.content.length === 0) return null;
    return {
      role: "assistant",
      content: stored.content,
      ...(stored.toolCalls && stored.toolCalls.length > 0 ? { toolCalls: stored.toolCalls } : {}),
    };
  }
  // tool
  if (!stored.toolCallId) return null;
  return { role: "tool", toolCallId: stored.toolCallId, name: stored.toolName ?? undefined, content: stored.content };
}

function messageChars(message: ChatMessage): number {
  let chars = message.content.length + 20;
  if (message.role === "assistant" && message.toolCalls) {
    for (const call of message.toolCalls) chars += call.name.length + call.arguments.length + 20;
  }
  return chars;
}

function countTokens(systemPrompt: string, messages: ChatMessage[]): number {
  let chars = systemPrompt.length;
  for (const message of messages) chars += messageChars(message);
  return Math.ceil(chars / 4);
}

/**
 * Index up to which messages can be dropped while keeping the transcript
 * valid: we only cut immediately before a user message, and always keep the
 * newest user turn. Returns 0 when nothing more can be dropped.
 */
function nextDropCount(messages: ChatMessage[]): number {
  let firstUser = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user") {
      firstUser = i;
      break;
    }
  }
  if (firstUser === -1) return 0;
  for (let i = firstUser + 1; i < messages.length; i++) {
    if (messages[i].role === "user") return i;
  }
  return 0;
}

export function buildModelContext(input: ContextInput): ContextResult {
  const budgetTokens = Math.max(500, input.budgetTokens);
  const maxChars = Math.max(200, input.maxToolResultChars);

  const converted = input.messages.map(toChatMessage).filter((m): m is ChatMessage => m !== null);
  let messages: ChatMessage[] = converted;
  let trimmedToolOutputs = false;
  let droppedMessages = false;
  let droppedCount = 0;

  // Cheap pass: shorten tool results that are longer than the configured cap.
  messages = messages.map((message) => {
    if (message.role !== "tool") return message;
    if (message.content.length <= maxChars) return message;
    trimmedToolOutputs = true;
    return { ...message, content: truncateMiddle(message.content, maxChars) };
  });

  const overBudget = () => countTokens(input.systemPrompt, messages) > budgetTokens;

  // Stage 1: replace old tool outputs with a placeholder, oldest first.
  if (overBudget()) {
    for (let i = 0; i < messages.length && overBudget(); i++) {
      const message = messages[i];
      if (message.role !== "tool") continue;
      if (message.content === OMITTED_TOOL_OUTPUT) continue;
      const copy = messages.slice();
      copy[i] = { ...message, content: OMITTED_TOOL_OUTPUT };
      if (countTokens(input.systemPrompt, copy) < countTokens(input.systemPrompt, messages)) {
        messages = copy;
        trimmedToolOutputs = true;
      }
    }
  }

  // Stage 2: drop whole old turns, oldest first.
  while (overBudget()) {
    const drop = nextDropCount(messages);
    if (drop <= 0) break;
    messages = messages.slice(drop);
    droppedCount += drop;
    droppedMessages = true;
  }

  const system: ChatMessage = { role: "system", content: input.systemPrompt };
  const finalMessages: ChatMessage[] = [system, ...messages];
  return {
    messages: finalMessages,
    estimatedTokens: countTokens(input.systemPrompt, messages),
    trimmedToolOutputs,
    droppedMessages,
    droppedCount,
  };
}
