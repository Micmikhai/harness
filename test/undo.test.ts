/* ==========================================================================
   UNDO TESTS  (test/undo.test.ts)
   /undo puts the touched files back the way they were at the start of the
   last turn: old bytes restored, newly created files removed. A second /undo
   rolls back the turn before that, and so on.
   ========================================================================== */

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { undoLastTurn } from "../src/agent/undo.ts";
import { openDatabase } from "../src/session/db.ts";
import { SessionStore } from "../src/session/store.ts";
import { makeTempDir, removeDir } from "./helpers.ts";

describe("undoLastTurn", () => {
  let root: string;
  let store: SessionStore;
  let sessionId: string;

  before(() => {
    root = makeTempDir("harness-undo-");
    store = new SessionStore(openDatabase(":memory:"));
    sessionId = store.createSession({ cwd: root, model: "auto", mode: "build" }).id;
  });

  after(() => {
    store.close();
    removeDir(root);
  });

  function snapshot(turnId: string, file: string, existed: boolean): void {
    const bytes = existed ? readFileSync(file) : null;
    store.addSnapshot({
      sessionId,
      turnId,
      path: file,
      existed,
      beforeData: bytes ? bytes.toString("base64") : null,
    });
  }

  test("returns null when there is nothing to undo", async () => {
    assert.equal(await undoLastTurn(store, sessionId), null);
  });

  test("restores an edited file and deletes a newly created file", async () => {
    const edited = path.join(root, "edited.txt");
    const created = path.join(root, "created.txt");
    writeFileSync(edited, "before turn\n");

    // Turn 1: edit an existing file and create a new one.
    snapshot("turn-1", edited, true);
    writeFileSync(edited, "after turn\n");
    snapshot("turn-1", created, false);
    writeFileSync(created, "brand new\n");

    const undone = await undoLastTurn(store, sessionId);
    assert.ok(undone);
    assert.equal(undone.turnId, "turn-1");
    assert.deepEqual(undone.restored, [edited]);
    assert.deepEqual(undone.deleted, [created]);
    assert.deepEqual(undone.failed, []);
    assert.equal(readFileSync(edited, "utf8"), "before turn\n");
    assert.equal(existsSync(created), false);

    // Nothing left to undo.
    assert.equal(await undoLastTurn(store, sessionId), null);
  });

  test("restores the state from before the whole turn when a file changed twice", async () => {
    const file = path.join(root, "twice.txt");
    writeFileSync(file, "v0\n");

    snapshot("turn-2", file, true);
    writeFileSync(file, "v1\n");
    snapshot("turn-2", file, true); // second edit in the same turn
    writeFileSync(file, "v2\n");

    const undone = await undoLastTurn(store, sessionId);
    assert.ok(undone);
    assert.deepEqual(undone.restored, [file]);
    assert.equal(readFileSync(file, "utf8"), "v0\n");
  });

  test("rolls back turns one at a time, newest first", async () => {
    const file = path.join(root, "chain.txt");
    writeFileSync(file, "start\n");

    snapshot("turn-3a", file, true);
    writeFileSync(file, "after 3a\n");
    snapshot("turn-3b", file, true);
    writeFileSync(file, "after 3b\n");

    const first = await undoLastTurn(store, sessionId);
    assert.ok(first);
    assert.equal(first.turnId, "turn-3b");
    assert.equal(readFileSync(file, "utf8"), "after 3a\n");

    const second = await undoLastTurn(store, sessionId);
    assert.ok(second);
    assert.equal(second.turnId, "turn-3a");
    assert.equal(readFileSync(file, "utf8"), "start\n");

    assert.equal(await undoLastTurn(store, sessionId), null);
  });

  test("does not complain when a newly created file was already deleted", async () => {
    const ghost = path.join(root, "ghost.txt");
    snapshot("turn-4", ghost, false);
    // The file is never created (or was deleted by the user): undo should be quiet.
    const undone = await undoLastTurn(store, sessionId);
    assert.ok(undone);
    assert.equal(undone.turnId, "turn-4");
    assert.deepEqual(undone.restored, []);
    assert.deepEqual(undone.deleted, []);
    assert.deepEqual(undone.failed, []);
  });

  test("restores exact bytes (including CRLF and binary-safe data)", async () => {
    const file = path.join(root, "bytes.bin");
    const original = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x41]);
    writeFileSync(file, original);

    snapshot("turn-5", file, true);
    writeFileSync(file, "changed\n");

    const undone = await undoLastTurn(store, sessionId);
    assert.ok(undone);
    assert.deepEqual([...readFileSync(file)], [...original]);
  });
});
