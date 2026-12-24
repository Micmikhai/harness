/* ==========================================================================
   SESSION STORE  (src/session/store.ts)
   Typed, small operations on top of the SQLite database. Everything here is
   plain SQL through node:sqlite's DatabaseSync; no ORM.

   A "session" is one conversation tied to a project folder. The agent loop
   reads the transcript from here at the start of every step, so the model
   never depends on memory inside the Node process.
   ========================================================================== */

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Mode, TodoItem, ToolCall, Usage } from "../types.ts";
import { stripControl } from "../util/text.ts";

export type MessageRole = "user" | "assistant" | "tool";

export interface SessionRow {
  id: string;
  title: string;
  cwd: string;
  model: string;
  mode: Mode;
  summary: string | null;
  /** Id of the last message included in `summary`. */
  summaryUpto: number;
  todos: TodoItem[];
  createdAt: number;
  updatedAt: number;
}

export interface StoredMessage {
  id: number;
  sessionId: string;
  role: MessageRole;
  content: string;
  toolCalls: ToolCall[] | null;
  toolCallId: string | null;
  toolName: string | null;
  reasoning: string | null;
  createdAt: number;
}

export interface NewMessage {
  role: MessageRole;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  reasoning?: string;
}

export interface TeamAssignmentRow {
  sessionId: string;
  model: string;
  assignedAt: number;
}

export interface TeamMessageRow {
  id: number;
  fromId: string;
  fromName: string;
  fromModel: string;
  toId: string;
  toName: string;
  toModel: string;
  body: string;
  reply: string;
  createdAt: number;
}

export interface NewTeamMessage {
  fromId: string;
  fromName: string;
  fromModel: string;
  toId: string;
  toName: string;
  toModel: string;
  body: string;
  reply: string;
}

export interface UsageTotals {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface SnapshotRow {
  id: number;
  sessionId: string;
  turnId: string;
  path: string;
  existed: boolean;
  /** Base64 of the file's bytes before the change; null when it did not exist. */
  beforeData: string | null;
  restoredAt: number | null;
  createdAt: number;
}

export type ToolCallStatus = "pending" | "allowed" | "denied" | "ok" | "error" | "blocked";

const TOOL_CALL_STATUSES: ToolCallStatus[] = ["pending", "allowed", "denied", "ok", "error", "blocked"];

/** One row of the tool audit log, as the web UI needs it. */
export interface ToolCallRow {
  id: number;
  sessionId: string;
  /** The assistant message that asked for the tool, when known. */
  messageId: number | null;
  turnId: string | null;
  name: string;
  arguments: string;
  status: ToolCallStatus;
  /** First ~1000 characters of the tool result, kept for the audit log. */
  result: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewSnapshot {
  sessionId: string;
  turnId: string;
  /** Absolute path of the file. */
  path: string;
  existed: boolean;
  /** Base64 of the file's bytes before the change; null when it did not exist. */
  beforeData: string | null;
}

type RawRow = Record<string, unknown>;

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Make the first line of a user message a short session title. */
export function titleFromText(text: string, maxLength = 60): string {
  const flat = stripControl(text).replace(/\s+/g, " ").trim();
  if (flat.length === 0) return "New session";
  return flat.length <= maxLength ? flat : flat.slice(0, maxLength - 1).trimEnd() + "…";
}

export class SessionStore {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  // ---------------------------------------------------------------- sessions

  createSession(input: { cwd: string; model: string; mode: Mode; title?: string }): SessionRow {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, cwd, model, mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.title ?? "New session", input.cwd, input.model, input.mode, now, now);
    return this.getSession(id)!;
  }

  getSession(id: string): SessionRow | null {
    const row = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as RawRow | undefined;
    return row ? mapSession(row) : null;
  }

  latestSessionForCwd(cwd: string): SessionRow | null {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE cwd = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1`)
      .get(cwd) as RawRow | undefined;
    return row ? mapSession(row) : null;
  }

  listSessions(limit = 20): SessionRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(limit) as RawRow[];
    return rows.map(mapSession);
  }

  /** Sessions that belong to one project folder, newest first. */
  listSessionsForCwd(cwd: string, limit = 50): SessionRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE cwd = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(cwd, limit) as RawRow[];
    return rows.map(mapSession);
  }

  updateSession(
    id: string,
    patch: Partial<{ model: string; mode: Mode; title: string; summary: string | null; summaryUpto: number; todos: TodoItem[] }>,
  ): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    if (patch.model !== undefined) {
      sets.push("model = ?");
      values.push(patch.model);
    }
    if (patch.mode !== undefined) {
      sets.push("mode = ?");
      values.push(patch.mode);
    }
    if (patch.title !== undefined) {
      sets.push("title = ?");
      values.push(patch.title);
    }
    if (patch.summary !== undefined) {
      sets.push("summary = ?");
      values.push(patch.summary);
    }
    if (patch.summaryUpto !== undefined) {
      sets.push("summary_upto = ?");
      values.push(patch.summaryUpto);
    }
    if (patch.todos !== undefined) {
      sets.push("todos = ?");
      values.push(JSON.stringify(patch.todos));
    }
    sets.push("updated_at = ?");
    values.push(Date.now());
    this.db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }

  touchSession(id: string): void {
    this.db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(Date.now(), id);
  }

  // ---------------------------------------------------------------- messages

  addMessage(sessionId: string, message: NewMessage): StoredMessage {
    const now = Date.now();
    const result = this.db
      .prepare(
        `INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, tool_name, reasoning, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        message.role,
        message.content,
        message.toolCalls && message.toolCalls.length > 0 ? JSON.stringify(message.toolCalls) : null,
        message.toolCallId ?? null,
        message.toolName ?? null,
        message.reasoning ?? null,
        now,
      );
    const id = asNumber(result.lastInsertRowid);
    return {
      id,
      sessionId,
      role: message.role,
      content: message.content,
      toolCalls: message.toolCalls && message.toolCalls.length > 0 ? message.toolCalls : null,
      toolCallId: message.toolCallId ?? null,
      toolName: message.toolName ?? null,
      reasoning: message.reasoning ?? null,
      createdAt: now,
    };
  }

  /** Messages after `afterId` (0 = all), oldest first. */
  getMessages(sessionId: string, afterId = 0): StoredMessage[] {
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE session_id = ? AND id > ? ORDER BY id ASC`)
      .all(sessionId, afterId) as RawRow[];
    return rows.map(mapMessage);
  }

  getMessageCount(sessionId: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE session_id = ?`).get(sessionId) as RawRow;
    return asNumber(row?.n);
  }

  // -------------------------------------------------------------- tool audit

  recordToolCall(input: {
    sessionId: string;
    messageId?: number;
    turnId?: string;
    name: string;
    arguments: string;
    status: ToolCallStatus;
  }): number {
    const now = Date.now();
    const result = this.db
      .prepare(
        `INSERT INTO tool_calls (session_id, message_id, turn_id, name, arguments, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.sessionId,
        input.messageId ?? null,
        input.turnId ?? null,
        input.name,
        input.arguments,
        input.status,
        now,
        now,
      );
    return asNumber(result.lastInsertRowid);
  }

  updateToolCall(id: number, status: ToolCallStatus, result?: string): void {
    this.db
      .prepare(`UPDATE tool_calls SET status = ?, result = ?, updated_at = ? WHERE id = ?`)
      .run(status, result ?? null, Date.now(), id);
  }

  /** Every audit row for a session, oldest first (used to rebuild the web UI). */
  listToolCallsForSession(sessionId: string): ToolCallRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM tool_calls WHERE session_id = ? ORDER BY id ASC`)
      .all(sessionId) as RawRow[];
    return rows.map(mapToolCallRow);
  }

  // ------------------------------------------------------------------- usage

  logUsage(sessionId: string, entry: { model: string; routedVia: string | null; usage: Usage }): void {
    this.db
      .prepare(
        `INSERT INTO usage_log (session_id, model, routed_via, prompt_tokens, completion_tokens, total_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        entry.model,
        entry.routedVia,
        entry.usage.promptTokens,
        entry.usage.completionTokens,
        entry.usage.totalTokens,
        Date.now(),
      );
  }

  sessionUsage(sessionId: string): UsageTotals {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens
         FROM usage_log WHERE session_id = ?`,
      )
      .get(sessionId) as RawRow | undefined;
    return {
      promptTokens: asNumber(row?.prompt_tokens),
      completionTokens: asNumber(row?.completion_tokens),
      totalTokens: asNumber(row?.total_tokens),
    };
  }

  // --------------------------------------------------------------- snapshots

  /** Save the bytes a file had before a tool changed it (base64 in `beforeData`). */
  addSnapshot(snapshot: NewSnapshot): void {
    this.db
      .prepare(
        `INSERT INTO snapshots (session_id, turn_id, path, existed, before_data, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        snapshot.sessionId,
        snapshot.turnId,
        snapshot.path,
        snapshot.existed ? 1 : 0,
        snapshot.beforeData,
        Date.now(),
      );
  }

  /** The most recent turn that still has un-restored snapshots, if any. */
  latestUndoableTurn(sessionId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT turn_id FROM snapshots
         WHERE session_id = ? AND restored_at IS NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(sessionId) as RawRow | undefined;
    return row ? asNullableString(row.turn_id) : null;
  }

  /** Every snapshot from one turn, oldest change first. */
  snapshotsForTurn(sessionId: string, turnId: string): SnapshotRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM snapshots WHERE session_id = ? AND turn_id = ? ORDER BY id ASC`)
      .all(sessionId, turnId) as RawRow[];
    return rows.map(mapSnapshot);
  }

  markSnapshotsRestored(ids: number[]): void {
    const statement = this.db.prepare(`UPDATE snapshots SET restored_at = ? WHERE id = ?`);
    const now = Date.now();
    for (const id of ids) statement.run(now, id);
  }

  // ------------------------------------------------------------- team line

  /** Remember the concrete model assigned to one desk (session). */
  setTeamAssignment(sessionId: string, model: string): void {
    this.db
      .prepare(
        `INSERT INTO team_assignments (session_id, model, assigned_at)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET model = excluded.model, assigned_at = excluded.assigned_at`,
      )
      .run(sessionId, model, Date.now());
  }

  /** Drop the assignment so the desk is locked for teammate communication again. */
  clearTeamAssignment(sessionId: string): void {
    this.db.prepare(`DELETE FROM team_assignments WHERE session_id = ?`).run(sessionId);
  }

  getTeamAssignment(sessionId: string): TeamAssignmentRow | null {
    const row = this.db.prepare(`SELECT * FROM team_assignments WHERE session_id = ?`).get(sessionId) as RawRow | undefined;
    return row ? mapTeamAssignment(row) : null;
  }

  listTeamAssignments(): TeamAssignmentRow[] {
    const rows = this.db.prepare(`SELECT * FROM team_assignments ORDER BY assigned_at ASC`).all() as RawRow[];
    return rows.map(mapTeamAssignment);
  }

  addTeamMessage(message: NewTeamMessage): number {
    const result = this.db
      .prepare(
        `INSERT INTO team_messages (from_id, from_name, from_model, to_id, to_name, to_model, body, reply, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.fromId,
        message.fromName,
        message.fromModel,
        message.toId,
        message.toName,
        message.toModel,
        message.body,
        message.reply,
        Date.now(),
      );
    return asNumber(result.lastInsertRowid);
  }

  listTeamMessages(limit = 30): TeamMessageRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM team_messages ORDER BY id DESC LIMIT ?`)
      .all(limit) as RawRow[];
    return rows.map(mapTeamMessage);
  }

  close(): void {
    this.db.close();
  }
}

function mapSession(row: RawRow): SessionRow {
  let todos: TodoItem[] = [];
  try {
    const parsed: unknown = JSON.parse(asString(row.todos, "[]"));
    if (Array.isArray(parsed)) {
      todos = parsed.filter(
        (item): item is TodoItem =>
          item !== null &&
          typeof item === "object" &&
          typeof (item as TodoItem).content === "string" &&
          ["pending", "in_progress", "completed"].includes((item as TodoItem).status),
      );
    }
  } catch {
    todos = [];
  }
  const mode: Mode = row.mode === "plan" ? "plan" : "build";
  return {
    id: asString(row.id),
    title: asString(row.title, "New session"),
    cwd: asString(row.cwd),
    model: asString(row.model),
    mode,
    summary: asNullableString(row.summary),
    summaryUpto: asNumber(row.summary_upto),
    todos,
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

function mapMessage(row: RawRow): StoredMessage {
  let toolCalls: ToolCall[] | null = null;
  const rawCalls = asNullableString(row.tool_calls);
  if (rawCalls) {
    try {
      const parsed: unknown = JSON.parse(rawCalls);
      if (Array.isArray(parsed)) {
        toolCalls = parsed.filter(
          (call): call is ToolCall =>
            call !== null &&
            typeof call === "object" &&
            typeof (call as ToolCall).id === "string" &&
            typeof (call as ToolCall).name === "string" &&
            typeof (call as ToolCall).arguments === "string",
        );
      }
    } catch {
      toolCalls = null;
    }
  }
  const role = row.role === "assistant" || row.role === "tool" ? row.role : "user";
  return {
    id: asNumber(row.id),
    sessionId: asString(row.session_id),
    role,
    content: asString(row.content),
    toolCalls,
    toolCallId: asNullableString(row.tool_call_id),
    toolName: asNullableString(row.tool_name),
    reasoning: asNullableString(row.reasoning),
    createdAt: asNumber(row.created_at),
  };
}

function mapToolCallRow(row: RawRow): ToolCallRow {
  const rawStatus = asString(row.status, "pending");
  const status = TOOL_CALL_STATUSES.includes(rawStatus as ToolCallStatus) ? (rawStatus as ToolCallStatus) : "pending";
  return {
    id: asNumber(row.id),
    sessionId: asString(row.session_id),
    messageId: row.message_id === null || row.message_id === undefined ? null : asNumber(row.message_id),
    turnId: asNullableString(row.turn_id),
    name: asString(row.name),
    arguments: asString(row.arguments),
    status,
    result: asNullableString(row.result),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

function mapTeamAssignment(row: RawRow): TeamAssignmentRow {
  return {
    sessionId: asString(row.session_id),
    model: asString(row.model),
    assignedAt: asNumber(row.assigned_at),
  };
}

function mapTeamMessage(row: RawRow): TeamMessageRow {
  return {
    id: asNumber(row.id),
    fromId: asString(row.from_id),
    fromName: asString(row.from_name),
    fromModel: asString(row.from_model),
    toId: asString(row.to_id),
    toName: asString(row.to_name),
    toModel: asString(row.to_model),
    body: asString(row.body),
    reply: asString(row.reply),
    createdAt: asNumber(row.created_at),
  };
}

function mapSnapshot(row: RawRow): SnapshotRow {
  return {
    id: asNumber(row.id),
    sessionId: asString(row.session_id),
    turnId: asString(row.turn_id),
    path: asString(row.path),
    existed: asNumber(row.existed) === 1,
    beforeData: asNullableString(row.before_data),
    restoredAt: row.restored_at === null || row.restored_at === undefined ? null : asNumber(row.restored_at),
    createdAt: asNumber(row.created_at),
  };
}
