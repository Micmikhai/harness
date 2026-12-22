/* ==========================================================================
   EDIT TOOL TESTS  (test/edit.test.ts)
   Two layers:
   - applyEdit(): the pure text-replacement rules (exact match, uniqueness,
     replaceAll, CRLF/LF leniency)
   - the edit tool on a real temp folder: read-before-edit, secrets refusal,
     path jail and snapshot-before-write
   ========================================================================== */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { applyEdit, editTool } from "../src/tools/edit.ts";
import { readTool } from "../src/tools/read.ts";
import { makeSnapshotContext, makeTempDir, removeDir } from "./helpers.ts";

describe("applyEdit (pure text logic)", () => {
  test("replaces a single unique match and keeps the rest of the file", () => {
    const original = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
    const outcome = applyEdit(original, "const b = 2;", "const b = 20;");
    assert.equal(outcome.ok, true);
    assert.equal(outcome.replacements, 1);
    assert.equal(outcome.content, "const a = 1;\nconst b = 20;\nconst c = 3;\n");
  });

  test("supports a multi-line replacement", () => {
    const original = "function f() {\n  return 1;\n}\n";
    const outcome = applyEdit(original, "function f() {\n  return 1;\n}", "function f() {\n  return 2;\n}");
    assert.equal(outcome.ok, true);
    assert.equal(outcome.content, "function f() {\n  return 2;\n}\n");
  });

  test("fails with a helpful error when oldString is not found", () => {
    const outcome = applyEdit("hello world\n", "goodbye", "hi");
    assert.equal(outcome.ok, false);
    assert.match(outcome.error ?? "", /not found/i);
  });

  test("refuses ambiguous matches unless replaceAll is true", () => {
    const original = "let x = 1;\nlet y = 1;\n";
    const once = applyEdit(original, "= 1;", "= 2;");
    assert.equal(once.ok, false);
    assert.match(once.error ?? "", /2 separate places/);

    const all = applyEdit(original, "= 1;", "= 2;", true);
    assert.equal(all.ok, true);
    assert.equal(all.replacements, 2);
    assert.equal(all.content, "let x = 2;\nlet y = 2;\n");
  });

  test("rejects empty oldString and no-op edits", () => {
    assert.match(applyEdit("abc", "", "x").error ?? "", /must not be empty/);
    assert.match(applyEdit("abc", "b", "b").error ?? "", /identical/);
  });

  test("allows deletion by replacing with an empty string", () => {
    const outcome = applyEdit("keep\ndrop me\nkeep2\n", "drop me\n", "");
    assert.equal(outcome.ok, true);
    assert.equal(outcome.content, "keep\nkeep2\n");
  });

  test("matches an LF oldString inside a CRLF file and keeps CRLF line endings", () => {
    const original = "line one\r\nline two\r\nline three\r\n";
    const outcome = applyEdit(original, "line two\nline three", "LINE TWO\nline 3");
    assert.equal(outcome.ok, true);
    assert.equal(outcome.content, "line one\r\nLINE TWO\r\nline 3\r\n");
    assert.equal(outcome.content?.includes("\n") && !outcome.content.includes("\r\n") ? "lf" : "crlf", "crlf");
  });

  test("matches a CRLF oldString inside an LF file and keeps LF line endings", () => {
    const original = "line one\nline two\nline three\n";
    const outcome = applyEdit(original, "line two\r\nline three", "LINE TWO\nline 3");
    assert.equal(outcome.ok, true);
    assert.equal(outcome.content, "line one\nLINE TWO\nline 3\n");
  });

  test("follows a CRLF file when the model sends LF in newString", () => {
    const original = "a\r\nb\r\n";
    const outcome = applyEdit(original, "a\r\nb", "A\nB");
    assert.equal(outcome.ok, true);
    assert.equal(outcome.content, "A\r\nB\r\n");
  });
});

describe("edit tool on disk", () => {
  let root: string;

  before(() => {
    root = makeTempDir("harness-edit-");
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "app.ts"), "const x = 1;\nconst y = 2;\n");
    writeFileSync(path.join(root, ".env"), "SECRET=123\n");
    writeFileSync(path.join(root, "win.txt"), "one\r\ntwo\r\n");
  });

  after(() => removeDir(root));

  const appAbs = () => path.join(root, "src", "app.ts");

  test("refuses to edit a file that was not read first", async () => {
    const { ctx, snapshots } = makeSnapshotContext(root);
    const result = await editTool.execute(
      { filePath: "src/app.ts", oldString: "const x = 1;", newString: "const x = 99;" },
      ctx,
    );
    assert.equal(result.ok, false);
    assert.match(result.content, /must read .* with the read tool before editing/i);
    assert.equal(readFileSync(appAbs(), "utf8"), "const x = 1;\nconst y = 2;\n");
    assert.equal(snapshots.length, 0);
  });

  test("edits after read, snapshots the file first, and reports the change", async () => {
    const { ctx, snapshots } = makeSnapshotContext(root);
    const read = await readTool.execute({ filePath: "src/app.ts" }, ctx);
    assert.equal(read.ok, true);
    assert.ok(ctx.readFiles.has(appAbs()));

    const result = await editTool.execute(
      { filePath: "src/app.ts", oldString: "const x = 1;", newString: "const x = 42;" },
      ctx,
    );
    assert.equal(result.ok, true);
    assert.match(result.summary ?? "", /edited src\/app\.ts \(\+1 -1\)/);
    assert.match(result.content, /Edited src\/app\.ts/);
    assert.match(result.content, /-const x = 1;/);
    assert.match(result.content, /\+const x = 42;/);
    assert.deepEqual(snapshots, [appAbs()]);
    assert.equal(readFileSync(appAbs(), "utf8"), "const x = 42;\nconst y = 2;\n");
  });

  test("preview returns a unified diff without touching the file", async () => {
    const { ctx } = makeSnapshotContext(root);
    ctx.readFiles.add(appAbs());
    const preview = await editTool.preview?.(
      { filePath: "src/app.ts", oldString: "const x = 42;", newString: "const x = 7;" },
      ctx,
    );
    assert.ok(preview);
    assert.match(preview, /-const x = 42;/);
    assert.match(preview, /\+const x = 7;/);
    assert.equal(readFileSync(appAbs(), "utf8"), "const x = 42;\nconst y = 2;\n");
  });

  test("a failing edit (text not found) leaves the file and snapshots untouched", async () => {
    const { ctx, snapshots } = makeSnapshotContext(root);
    ctx.readFiles.add(appAbs());
    const before = readFileSync(appAbs(), "utf8");
    const result = await editTool.execute(
      { filePath: "src/app.ts", oldString: "this text is not in the file", newString: "x" },
      ctx,
    );
    assert.equal(result.ok, false);
    assert.match(result.content, /not found/i);
    assert.equal(readFileSync(appAbs(), "utf8"), before);
    assert.equal(snapshots.length, 0);
  });

  test("refuses secrets files even if they were somehow marked as read", async () => {
    const { ctx } = makeSnapshotContext(root);
    ctx.readFiles.add(path.join(root, ".env"));
    const result = await editTool.execute({ filePath: ".env", oldString: "SECRET=123", newString: "SECRET=0" }, ctx);
    assert.equal(result.ok, false);
    assert.match(result.content, /Refusing to edit \.env/);
    assert.equal(readFileSync(path.join(root, ".env"), "utf8"), "SECRET=123\n");
  });

  test("refuses paths outside the project folder", async () => {
    const { ctx } = makeSnapshotContext(root);
    const result = await editTool.execute({ filePath: "../outside.txt", oldString: "a", newString: "b" }, ctx);
    assert.equal(result.ok, false);
    assert.match(result.content, /outside the project folder/);
  });

  test("keeps CRLF line endings when editing a CRLF file", async () => {
    const { ctx } = makeSnapshotContext(root);
    ctx.readFiles.add(path.join(root, "win.txt"));
    const result = await editTool.execute({ filePath: "win.txt", oldString: "one\ntwo", newString: "ONE\nTWO" }, ctx);
    assert.equal(result.ok, true);
    assert.equal(readFileSync(path.join(root, "win.txt"), "utf8"), "ONE\r\nTWO\r\n");
  });
});
