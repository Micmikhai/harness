/* ==========================================================================
   WEB ENTRIES  (src/web/entries.ts)
   Turns the stored conversation into the simple list of bubbles the web UI
   draws. SQLite keeps four kinds of rows (user / assistant / tool messages
   plus the tool audit log); the browser wants two (user and assistant, with
   tool cards attached to the assistant turn that asked for them).

   The runtime can also pass a small "overlay" for things that are not in the
   database yet: the text that is streaming right now, and the live status of
   a tool that is running or waiting for approval.
   ========================================================================== */

import { describeToolCall } from "../agent/loop.ts";
import type { SessionStore, StoredMessage, ToolCallRow, ToolCallStatus } from "../session/store.ts";
import type { ToolCall } from "../types.ts";
import { oneLine, stripControl } from "../util/text.ts";
import type { UiAssistantEntry, UiEntry, UiTool, UiToolStatus } from "./protocol.ts";

/** Transient state that only exists while a turn is running. */
export interface EntryOverlay {
  /** Extra card fields (status, summary, preview, ...) keyed by tool call id. */
  tools?: Map<string, Partial<UiTool>>;
  /** Assistant text streaming right now; not saved to SQLite yet. */
  draft?: { text: string; reasoning: string } | null;
}

const MAX_ARGUMENT_CHARS = 4_000;
const MAX_CONTENT_CHARS = 20_000;
const MAX_SUMMARY_CHARS = 160;

/**
 * Build the entry list for one session, oldest first. Draft text (if any) is
 * appended as a final assistant entry with the id "live".
 */
export function buildEntries(store: SessionStore, sessionId: string, overlay: EntryOverlay = {}): UiEntry[] {
  const messages = store.getMessages(sessionId, 0);
  const auditRows = store.listToolCallsForSession(sessionId);

  const auditsByMessage = new Map<number, ToolCallRow[]>();
  for (const row of auditRows) {
    if (row.messageId === null) continue;
    const list = auditsByMessage.get(row.messageId);
    if (list) list.push(row);
    else auditsByMessage.set(row.messageId, [row]);
  }

  // Tool results are stored as separate messages. Index them by tool call id
  // so the assistant entry can show its own results (several calls in one
  // message are matched in order).
  const resultsByCall = new Map<string, StoredMessage[]>();
  for (const message of messages) {
    if (message.role !== "tool" || !message.toolCallId) continue;
    const list = resultsByCall.get(message.toolCallId);
    if (list) list.push(message);
    else resultsByCall.set(message.toolCallId, [message]);
  }
  const takeResult = (callId: string): StoredMessage | null => {
    const list = resultsByCall.get(callId);
    return list && list.length > 0 ? (list.shift() as StoredMessage) : null;
  };

  const entries: UiEntry[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      entries.push({ kind: "user", id: message.id, text: message.content, at: message.createdAt });
      continue;
    }
    if (message.role !== "assistant") continue;

    const tools: UiTool[] = [];
    const auditRowsForMessage = auditsByMessage.get(message.id) ?? [];
    const usedRows = new Set<ToolCallRow>();
    for (const call of message.toolCalls ?? []) {
      const audit = matchAuditRow(auditRowsForMessage, usedRows, call);
      const result = takeResult(call.id);
      tools.push(buildToolCard(call, audit, result, overlay.tools?.get(call.id)));
    }

    const hasText = message.content.trim().length > 0;
    const hasReasoning = Boolean(message.reasoning && message.reasoning.trim().length > 0);
    if (!hasText && !hasReasoning && tools.length === 0) continue;

    const entry: UiAssistantEntry = {
      kind: "assistant",
      id: message.id,
      text: message.content,
      tools,
      at: message.createdAt,
    };
    if (message.reasoning && message.reasoning.length > 0) entry.reasoning = message.reasoning;
    entries.push(entry);
  }

  const draft = overlay.draft;
  if (draft && (draft.text.length > 0 || draft.reasoning.length > 0)) {
    const live: UiAssistantEntry = {
      kind: "assistant",
      id: "live",
      text: draft.text,
      tools: [],
      at: Date.now(),
    };
    if (draft.reasoning.length > 0) live.reasoning = draft.reasoning;
    entries.push(live);
  }

  return entries;
}

/** Find the audit row for one tool call (same message, same tool name, in order). */
function matchAuditRow(rows: ToolCallRow[], used: Set<ToolCallRow>, call: ToolCall): ToolCallRow | undefined {
  const byName = rows.find((row) => !used.has(row) && row.name === call.name);
  const fallback = byName ?? rows.find((row) => !used.has(row));
  if (fallback) used.add(fallback);
  return fallback;
}

function buildToolCard(call: ToolCall, audit: ToolCallRow | undefined, result: StoredMessage | null, live: Partial<UiTool> | undefined): UiTool {
  const status: UiToolStatus = audit ? mapAuditStatus(audit.status) : result ? "ok" : "pending";
  const card: UiTool = {
    id: call.id,
    name: call.name,
    title: describeToolCall(call.name, call.arguments),
    arguments: clip(stripControl(call.arguments), MAX_ARGUMENT_CHARS),
    status,
  };

  const content = result?.content ?? audit?.result ?? "";
  if (content.length > 0) {
    const safe = stripControl(content);
    card.content = clip(safe, MAX_CONTENT_CHARS);
    card.summary = oneLine(safe, MAX_SUMMARY_CHARS);
  }

  if (live) {
    if (live.status !== undefined) card.status = live.status;
    if (live.summary !== undefined) card.summary = live.summary;
    if (live.content !== undefined) card.content = live.content;
    if (live.preview !== undefined) card.preview = live.preview;
    if (live.question !== undefined) card.question = live.question;
  }
  return card;
}

function mapAuditStatus(status: ToolCallStatus): UiToolStatus {
  switch (status) {
    case "ok":
      return "ok";
    case "error":
      return "error";
    case "denied":
      return "denied";
    case "blocked":
      return "blocked";
    case "allowed":
      return "running";
    default:
      return "pending";
  }
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [${text.length - max} more characters]`;
}
