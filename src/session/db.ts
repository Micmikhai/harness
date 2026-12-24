/* ==========================================================================
   DATABASE SETUP  (src/session/db.ts)
   Opens (or creates) the SQLite file at ~/.harness/harness.db using Node's
   built-in node:sqlite module - no native packages, no ORM.

   It also creates the tables on first run:
     sessions   - one row per conversation (folder, model, mode, summary, todos)
     messages   - the conversation transcript, rebuilt into the prompt each turn
     tool_calls - an audit log of every tool the model asked for and what happened
     usage_log  - token counts per model call, for stats
     snapshots  - copies of files taken before edit/write, so /undo can restore them
     team_assignments - specific per-desk model choices that unlock the Team line
     team_messages    - the audit trail of teammate-to-teammate messages
   ========================================================================== */

import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  cwd          TEXT NOT NULL,
  model        TEXT NOT NULL,
  mode         TEXT NOT NULL DEFAULT 'build',
  summary      TEXT,
  summary_upto INTEGER NOT NULL DEFAULT 0,
  todos        TEXT NOT NULL DEFAULT '[]',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role         TEXT NOT NULL,
  content      TEXT NOT NULL DEFAULT '',
  tool_calls   TEXT,
  tool_call_id TEXT,
  tool_name    TEXT,
  reasoning    TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);

CREATE TABLE IF NOT EXISTS tool_calls (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   TEXT NOT NULL,
  message_id   INTEGER,
  turn_id      TEXT,
  name         TEXT NOT NULL,
  arguments    TEXT NOT NULL,
  status       TEXT NOT NULL,
  result       TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_log (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id        TEXT NOT NULL,
  model             TEXT NOT NULL,
  routed_via        TEXT,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshots (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id     TEXT NOT NULL,
  turn_id        TEXT NOT NULL,
  path           TEXT NOT NULL,
  existed        INTEGER NOT NULL,
  before_data    TEXT,
  restored_at    INTEGER,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_session ON snapshots(session_id, turn_id);

CREATE TABLE IF NOT EXISTS team_assignments (
  session_id  TEXT PRIMARY KEY,
  model       TEXT NOT NULL,
  assigned_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS team_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id    TEXT NOT NULL,
  from_name  TEXT NOT NULL,
  from_model TEXT NOT NULL,
  to_id      TEXT NOT NULL,
  to_name    TEXT NOT NULL,
  to_model   TEXT NOT NULL,
  body       TEXT NOT NULL,
  reply      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_messages_created ON team_messages(id DESC);
`;

/** Open the database file (creating folders and tables as needed). */
export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  // WAL lets reads continue while a write is in progress; harmless in memory.
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 3000;");
  db.exec(SCHEMA);
  return db;
}

/** Number of the newest migration applied. Bump when changing SCHEMA above. */
export const SCHEMA_VERSION = 2;
