/* ==========================================================================
   SESSION STORE TESTS  (test/store.test.ts)
   Tests the SQLite layer with an in-memory database: sessions, messages,
   tool-call audit rows, usage totals, snapshots and title generation.
   ========================================================================== */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { openDatabase } from "../src/session/db.ts";
import { SessionStore, titleFromText } from "../src/session/store.ts";

function makeStore(): SessionStore {
  return new SessionStore(openDatabase(":memory:"));
}

describe("titleFromText", () => {
  test("collapses whitespace and control characters", () => {
    assert.equal(titleFromText("  hello\n\tworld  "), "hello world");
    assert.equal(titleFromText("a\u001b[31mb"), "ab");
  });

  test("falls back for empty text and truncates long text with an ellipsis", () => {
    assert.equal(titleFromText("   "), "New session");
    const long = titleFromText("word ".repeat(40), 20);
    assert.equal(long.length, 20);
    assert.ok(long.endsWith("…"));
  });
});

describe("SessionStore sessions", () => {
  test("creates and reads a session with defaults", () => {
    const store = makeStore();
    try {
      const session = store.createSession({ cwd: "C:\\proj", model: "auto", mode: "build" });
      assert.equal(session.title, "New session");
      assert.equal(session.mode, "build");
      assert.equal(session.model, "auto");
      assert.equal(session.summary, null);
      assert.equal(session.summaryUpto, 0);
      assert.deepEqual(session.todos, []);
      assert.equal(store.getSession(session.id)?.id, session.id);
      assert.equal(store.getSession("missing"), null);
    } finally {
      store.close();
    }
  });

  test("latestSessionForCwd follows updated_at and ignores other folders", () => {
    const store = makeStore();
    try {
      const first = store.createSession({ cwd: "C:\\a", model: "auto", mode: "build" });
      const second = store.createSession({ cwd: "C:\\a", model: "auto", mode: "plan" });
      store.createSession({ cwd: "C:\\b", model: "auto", mode: "build" });
      assert.equal(store.latestSessionForCwd("C:\\a")?.id, second.id);

      // Touch the older one into the future so it becomes the latest again.
      store.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(Date.now() + 10_000, first.id);
      assert.equal(store.latestSessionForCwd("C:\\a")?.id, first.id);
      assert.equal(store.latestSessionForCwd("C:\\nowhere"), null);
    } finally {
      store.close();
    }
  });

  test("listSessions returns newest first and respects the limit", () => {
    const store = makeStore();
    try {
      const a = store.createSession({ cwd: "C:\\a", model: "auto", mode: "build" });
      const b = store.createSession({ cwd: "C:\\b", model: "auto", mode: "build" });
      const c = store.createSession({ cwd: "C:\\c", model: "auto", mode: "build" });
      for (const [session, time] of [
        [a, 1000],
        [b, 3000],
        [c, 2000],
      ] as const) {
        store.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(time, session.id);
      }
      assert.deepEqual(
        store.listSessions(10).map((session) => session.id),
        [b.id, c.id, a.id],
      );
      assert.equal(store.listSessions(2).length, 2);
    } finally {
      store.close();
    }
  });

  test("updateSession changes only the fields given", () => {
    const store = makeStore();
    try {
      const session = store.createSession({ cwd: "C:\\proj", model: "auto", mode: "build" });
      store.updateSession(session.id, { model: "auto:coding", mode: "plan", title: "Named", summary: "sum", summaryUpto: 7 });
      store.updateSession(session.id, { todos: [{ content: "do it", status: "in_progress" }] });
      const updated = store.getSession(session.id);
      assert.equal(updated?.model, "auto:coding");
      assert.equal(updated?.mode, "plan");
      assert.equal(updated?.title, "Named");
      assert.equal(updated?.summary, "sum");
      assert.equal(updated?.summaryUpto, 7);
      assert.deepEqual(updated?.todos, [{ content: "do it", status: "in_progress" }]);

      store.updateSession(session.id, { summary: null });
      assert.equal(store.getSession(session.id)?.summary, null);
      assert.equal(store.getSession(session.id)?.model, "auto:coding");
    } finally {
      store.close();
    }
  });
});

describe("SessionStore messages and audit", () => {
  test("addMessage stores content, tool calls, reasoning and returns increasing ids", () => {
    const store = makeStore();
    try {
      const session = store.createSession({ cwd: "C:\\proj", model: "auto", mode: "build" });
      const other = store.createSession({ cwd: "C:\\other", model: "auto", mode: "build" });

      const user = store.addMessage(session.id, { role: "user", content: "hello" });
      const toolCalls = [{ id: "c1", name: "read", arguments: '{"filePath":"a.ts"}' }];
      const assistant = store.addMessage(session.id, {
        role: "assistant",
        content: "",
        toolCalls,
        reasoning: "thinking...",
      });
      const tool = store.addMessage(session.id, {
        role: "tool",
        content: "file body",
        toolCallId: "c1",
        toolName: "read",
      });

      assert.ok(user.id < assistant.id && assistant.id < tool.id);
      assert.deepEqual(assistant.toolCalls, toolCalls);
      assert.equal(assistant.reasoning, "thinking...");
      assert.equal(tool.toolCallId, "c1");
      assert.equal(tool.toolName, "read");

      const all = store.getMessages(session.id);
      assert.deepEqual(all.map((message) => message.role), ["user", "assistant", "tool"]);
      assert.deepEqual(all[1].toolCalls, toolCalls);

      // Messages from another session never leak in.
      assert.equal(store.getMessages(other.id).length, 0);
      assert.equal(store.getMessageCount(session.id), 3);

      // afterId selects only newer messages (used after /compact).
      assert.deepEqual(
        store.getMessages(session.id, user.id).map((message) => message.role),
        ["assistant", "tool"],
      );
      assert.deepEqual(
        store.getMessages(session.id, tool.id).map((message) => message.role),
        [],
      );
    } finally {
      store.close();
    }
  });

  test("recordToolCall and updateToolCall keep an audit trail", () => {
    const store = makeStore();
    try {
      const session = store.createSession({ cwd: "C:\\proj", model: "auto", mode: "build" });
      const id = store.recordToolCall({
        sessionId: session.id,
        messageId: 5,
        turnId: "turn-1",
        name: "bash",
        arguments: '{"command":"echo hi"}',
        status: "pending",
      });
      store.updateToolCall(id, "allowed");
      store.updateToolCall(id, "ok", "hi\n");
      const row = store.db.prepare("SELECT * FROM tool_calls WHERE id = ?").get(id) as Record<string, unknown>;
      assert.equal(row.name, "bash");
      assert.equal(row.status, "ok");
      assert.equal(row.result, "hi\n");
      assert.equal(row.turn_id, "turn-1");
      assert.equal(row.message_id, 5);
    } finally {
      store.close();
    }
  });

  test("logUsage accumulates token totals per session", () => {
    const store = makeStore();
    try {
      const session = store.createSession({ cwd: "C:\\proj", model: "auto", mode: "build" });
      const other = store.createSession({ cwd: "C:\\other", model: "auto", mode: "build" });
      store.logUsage(session.id, { model: "auto", routedVia: "p/m1", usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } });
      store.logUsage(session.id, { model: "auto", routedVia: "p/m2", usage: { promptTokens: 20, completionTokens: 7, totalTokens: 27 } });
      store.logUsage(other.id, { model: "auto", routedVia: null, usage: { promptTokens: 100, completionTokens: 100, totalTokens: 200 } });
      assert.deepEqual(store.sessionUsage(session.id), { promptTokens: 30, completionTokens: 12, totalTokens: 42 });
      assert.deepEqual(store.sessionUsage("missing"), { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    } finally {
      store.close();
    }
  });
});

describe("SessionStore snapshots", () => {
  test("tracks the latest undoable turn and marks snapshots restored", () => {
    const store = makeStore();
    try {
      const session = store.createSession({ cwd: "C:\\proj", model: "auto", mode: "build" });
      assert.equal(store.latestUndoableTurn(session.id), null);

      store.addSnapshot({ sessionId: session.id, turnId: "turn-1", path: "C:\\proj\\a.ts", existed: true, beforeData: "b2xk" });
      store.addSnapshot({ sessionId: session.id, turnId: "turn-2", path: "C:\\proj\\b.ts", existed: false, beforeData: null });
      assert.equal(store.latestUndoableTurn(session.id), "turn-2");

      const turn2 = store.snapshotsForTurn(session.id, "turn-2");
      assert.equal(turn2.length, 1);
      assert.equal(turn2[0].path, "C:\\proj\\b.ts");
      assert.equal(turn2[0].existed, false);
      assert.equal(turn2[0].beforeData, null);
      assert.equal(turn2[0].restoredAt, null);

      store.markSnapshotsRestored(turn2.map((snapshot) => snapshot.id));
      assert.equal(store.latestUndoableTurn(session.id), "turn-1");
      const turn1 = store.snapshotsForTurn(session.id, "turn-1");
      assert.equal(turn1[0].existed, true);
      assert.equal(turn1[0].beforeData, "b2xk");
      assert.equal(turn1[0].restoredAt, null, "turn 1 has not been undone yet");
      const turn2After = store.snapshotsForTurn(session.id, "turn-2");
      assert.notEqual(turn2After[0].restoredAt, null, "turn 2 is already undone");

      store.markSnapshotsRestored(turn1.map((snapshot) => snapshot.id));
      assert.equal(store.latestUndoableTurn(session.id), null);
      const turn1After = store.snapshotsForTurn(session.id, "turn-1");
      assert.notEqual(turn1After[0].restoredAt, null);
    } finally {
      store.close();
    }
  });
});
