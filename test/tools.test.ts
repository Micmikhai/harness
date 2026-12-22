/* ==========================================================================
   TOOL TESTS  (test/tools.test.ts)
   Exercises the read, glob, grep, write and bash tools on a real temporary
   project, plus the registry rules (which tools Plan mode may see, argument
   parsing/validation).
   ========================================================================== */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { bashTool, buildInvocation, childEnvironment, detectShell } from "../src/tools/bash.ts";
import { globTool } from "../src/tools/glob.ts";
import { grepTool } from "../src/tools/grep.ts";
import {
  getTool,
  parseToolArguments,
  toolDefinitionsForMode,
  toolsForMode,
  validateToolArguments,
} from "../src/tools/registry.ts";
import { writeTool } from "../src/tools/write.ts";
import { makeSnapshotContext, makeTempDir, removeDir } from "./helpers.ts";

describe("tool registry and plan mode", () => {
  test("Plan mode exposes only read-only tools", () => {
    assert.deepEqual(
      toolsForMode("plan").map((tool) => tool.name),
      ["read", "glob", "grep", "todowrite", "switch_mode"],
    );
    const planNames = toolDefinitionsForMode("plan").map((definition) => definition.function.name);
    for (const name of ["edit", "write", "bash"]) assert.equal(planNames.includes(name), false);
  });

  test("Build mode exposes every tool and valid JSON schemas", () => {
    const definitions = toolDefinitionsForMode("build");
    const names = definitions.map((definition) => definition.function.name);
    for (const name of ["read", "glob", "grep", "edit", "write", "bash", "todowrite", "switch_mode"]) {
      assert.ok(names.includes(name), `missing tool ${name}`);
    }
    for (const definition of definitions) {
      assert.equal(definition.type, "function");
      assert.equal(definition.function.parameters.type, "object");
      assert.equal("$schema" in definition.function.parameters, false);
    }
    const editSchema = definitions.find((definition) => definition.function.name === "edit");
    assert.deepEqual(editSchema?.function.parameters.required, ["filePath", "oldString", "newString"]);
  });

  test("parseToolArguments rejects broken JSON and non-objects with advice", () => {
    assert.equal(parseToolArguments("{not json").ok, false);
    const arr = parseToolArguments("[1,2]");
    assert.equal(arr.ok, false);
    if (!arr.ok) assert.match(arr.error, /JSON object/);
    const good = parseToolArguments('{"filePath":"a.ts"}');
    assert.equal(good.ok, true);
  });

  test("validateToolArguments reports what is wrong", () => {
    const read = getTool("read");
    assert.ok(read);
    const bad = validateToolArguments(read, { filePath: "a.ts", limit: -3 });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.match(bad.error, /limit/);
    const good = validateToolArguments(read, { filePath: "a.ts" });
    assert.equal(good.ok, true);
  });
});

describe("read tool", () => {
  let root: string;

  before(() => {
    root = makeTempDir("harness-tools-");
    mkdirSync(path.join(root, "src", "nested"), { recursive: true });
    mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(path.join(root, "src", "app.ts"), "line one\nline two\nline three\nline four\n");
    writeFileSync(path.join(root, "src", "nested", "util.ts"), "export const util = () => 1;\n");
    writeFileSync(path.join(root, "README.md"), "# Demo\n\nSome words about the demo.\n");
    writeFileSync(path.join(root, ".env"), "API_KEY=super-secret\n");
    writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
    writeFileSync(path.join(root, "data.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]));
    writeFileSync(path.join(root, "empty.txt"), "");
  });

  after(() => removeDir(root));

  test("returns numbered lines and unlocks the file for editing", async () => {
    const { ctx } = makeSnapshotContext(root);
    const result = await getTool("read")!.execute({ filePath: "src/app.ts" }, ctx);
    assert.equal(result.ok, true);
    assert.match(result.content, /^src\/app\.ts · 4 lines\n  1\| line one/);
    assert.match(result.content, /  4\| line four/);
    assert.equal(result.summary, "4 of 4 lines");
    assert.ok(ctx.readFiles.has(path.join(root, "src", "app.ts")));
  });

  test("honours offset and limit and says more lines follow", async () => {
    const { ctx } = makeSnapshotContext(root);
    const result = await getTool("read")!.execute({ filePath: "src/app.ts", offset: 2, limit: 2 }, ctx);
    assert.equal(result.ok, true);
    assert.match(result.content, /showing 2-3/);
    assert.match(result.content, /  2\| line two\n  3\| line three/);
    assert.match(result.content, /more lines follow/);
    assert.equal(result.summary, "2 of 4 lines");
  });

  test("reports empty, missing, directory and binary files clearly", async () => {
    const { ctx } = makeSnapshotContext(root);
    const tool = getTool("read")!;
    assert.match((await tool.execute({ filePath: "empty.txt" }, ctx)).content, /file is empty/);
    const missing = await tool.execute({ filePath: "nope.txt" }, ctx);
    assert.equal(missing.ok, false);
    assert.match(missing.content, /File not found: nope\.txt/);
    assert.match((await tool.execute({ filePath: "src" }, ctx)).content, /is a directory/);
    const binary = await tool.execute({ filePath: "data.bin" }, ctx);
    assert.equal(binary.ok, false);
    assert.match(binary.content, /binary file/);
  });

  test("refuses secrets files and does not unlock them", async () => {
    const { ctx } = makeSnapshotContext(root);
    const result = await getTool("read")!.execute({ filePath: ".env" }, ctx);
    assert.equal(result.ok, false);
    assert.match(result.content, /Refusing to read \.env/);
    assert.equal(result.content.includes("super-secret"), false);
    assert.equal(ctx.readFiles.has(path.join(root, ".env")), false);
  });

  test("refuses paths outside the project", async () => {
    const { ctx } = makeSnapshotContext(root);
    const result = await getTool("read")!.execute({ filePath: "../../etc/passwd" }, ctx);
    assert.equal(result.ok, false);
    assert.match(result.content, /outside the project folder/);
  });

  test("glob finds files, honours patterns and hides ignored things", async () => {
    const { ctx } = makeSnapshotContext(root);
    const all = await globTool.execute({ pattern: "**/*" }, ctx);
    assert.equal(all.ok, true);
    assert.match(all.content, /src\/app\.ts/);
    assert.match(all.content, /src\/nested\/util\.ts/);
    assert.match(all.content, /README\.md/);
    assert.equal(all.content.includes("node_modules"), false);
    assert.equal(all.content.includes(".env"), false);
    assert.equal(all.content.includes("data.bin"), false);

    const ts = await globTool.execute({ pattern: "*.ts" }, ctx);
    assert.equal(ts.ok, true);
    assert.match(ts.content, /src\/nested\/util\.ts/);
    assert.equal(ts.content.includes("README.md"), false);

    const scoped = await globTool.execute({ pattern: "**/*", path: "src" }, ctx);
    assert.equal(scoped.ok, true);
    assert.match(scoped.content, /src\/app\.ts/);
    assert.equal(scoped.content.includes("README.md"), false);

    const none = await globTool.execute({ pattern: "**/*.rs" }, ctx);
    assert.equal(none.ok, true);
    assert.match(none.content, /No files matched/);
    assert.equal(none.summary, "0 files");
  });

  test("grep finds matching lines with path and line number", async () => {
    const { ctx } = makeSnapshotContext(root);
    const result = await grepTool.execute({ pattern: "line t" }, ctx);
    assert.equal(result.ok, true);
    assert.match(result.content, /src\/app\.ts:2: line two/);
    assert.match(result.content, /src\/app\.ts:3: line three/);
    assert.equal(result.content.includes("super-secret"), false);

    const filtered = await grepTool.execute({ pattern: "demo", include: "*.md", caseInsensitive: true }, ctx);
    assert.equal(filtered.ok, true);
    assert.match(filtered.content, /README\.md:3: Some words about the demo\./);
    assert.equal(filtered.content.includes("src/app.ts"), false);

    const none = await grepTool.execute({ pattern: "zzzz-not-there" }, ctx);
    assert.equal(none.ok, true);
    assert.match(none.content, /No matches/);

    const invalid = await grepTool.execute({ pattern: "([unclosed" }, ctx);
    assert.equal(invalid.ok, false);
    assert.match(invalid.content, /Invalid regular expression/);
  });

  test("write creates new files (with folders) and refuses secret or jail escapes", async () => {
    const { ctx, snapshots } = makeSnapshotContext(root);
    const created = await writeTool.execute({ filePath: "new/dir/hello.txt", content: "hi there\n" }, ctx);
    assert.equal(created.ok, true);
    assert.match(created.summary ?? "", /created new\/dir\/hello\.txt \(1 lines\)/);
    assert.equal(readFileSync(path.join(root, "new", "dir", "hello.txt"), "utf8"), "hi there\n");
    assert.deepEqual(snapshots, [path.join(root, "new", "dir", "hello.txt")]);

    const secret = await writeTool.execute({ filePath: "config/.env.local", content: "X=1" }, ctx);
    assert.equal(secret.ok, false);
    assert.match(secret.content, /Refusing to write/);
    assert.equal(readFileSync(path.join(root, ".env"), "utf8"), "API_KEY=super-secret\n");

    const escape = await writeTool.execute({ filePath: "../escape.txt", content: "nope" }, ctx);
    assert.equal(escape.ok, false);
    assert.match(escape.content, /outside the project folder/);
  });

  test("write refuses to overwrite an existing file until it has been read", async () => {
    const { ctx } = makeSnapshotContext(root);
    const target = path.join(root, "README.md");
    const before = readFileSync(target, "utf8");

    const refused = await writeTool.execute({ filePath: "README.md", content: "overwritten\n" }, ctx);
    assert.equal(refused.ok, false);
    assert.match(refused.content, /Read it with the read tool before overwriting/);
    assert.equal(readFileSync(target, "utf8"), before);

    const read = await getTool("read")!.execute({ filePath: "README.md" }, ctx);
    assert.equal(read.ok, true);
    const overwritten = await writeTool.execute({ filePath: "README.md", content: "overwritten\n" }, ctx);
    assert.equal(overwritten.ok, true);
    assert.match(overwritten.content, /Overwrote README\.md/);
    assert.equal(readFileSync(target, "utf8"), "overwritten\n");
  });
});

describe("bash tool", () => {
  let root: string;

  before(() => {
    root = makeTempDir("harness-bash-");
  });

  after(() => removeDir(root));

  test("runs a command, captures output and reports exit 0", async () => {
    const { ctx } = makeSnapshotContext(root);
    const result = await bashTool.execute({ command: 'node -e "console.log(\'hello from node\')"' }, ctx);
    assert.equal(result.ok, true, result.content);
    assert.match(result.content, /hello from node/);
    assert.match(result.summary ?? "", /exit 0/);
  });

  test("passes a non-zero exit code through and marks the result as failed", async () => {
    const { ctx } = makeSnapshotContext(root);
    const result = await bashTool.execute({ command: 'node -e "process.exit(3)"' }, ctx);
    assert.equal(result.ok, false);
    assert.match(result.content, /\[exit code: 3\]/);
    assert.match(result.summary ?? "", /exit 3/);
  });

  test("runs in the chosen workdir and rejects workdirs outside the project", async () => {
    const { ctx } = makeSnapshotContext(root);
    mkdirSync(path.join(root, "sub"), { recursive: true });
    const result = await bashTool.execute({ command: "node -e \"console.log(process.cwd())\"", workdir: "sub" }, ctx);
    assert.equal(result.ok, true, result.content);
    assert.ok(result.content.toLowerCase().includes(path.join(root, "sub").toLowerCase()));
    const escape = await bashTool.execute({ command: "echo hi", workdir: ".." }, ctx);
    assert.equal(escape.ok, false);
    assert.match(escape.content, /outside the project folder/);
  });

  test("stops a long-running command when the timeout is reached", async () => {
    const { ctx } = makeSnapshotContext(root);
    const started = Date.now();
    const result = await bashTool.execute(
      { command: 'node -e "setTimeout(() => {}, 30000)"', timeout: 1000 },
      ctx,
    );
    const elapsed = Date.now() - started;
    assert.equal(result.ok, false);
    assert.match(result.content, /timed out/);
    assert.match(result.summary ?? "", /timed out/);
    assert.ok(elapsed < 10_000, `expected the timeout to stop the command quickly, took ${elapsed}ms`);
  });

  test("stops a long-running command when the user aborts", async () => {
    const { ctx } = makeSnapshotContext(root);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const result = await bashTool.execute(
      { command: 'node -e "setTimeout(() => {}, 30000)"', timeout: 20_000 },
      { ...ctx, signal: controller.signal },
    );
    assert.equal(result.ok, false);
    assert.match(result.content, /stopped by user/);
  });

  test("preview shows the command and the shell", async () => {
    const { ctx } = makeSnapshotContext(root);
    const preview = await bashTool.preview?.({ command: "echo hi" }, ctx);
    assert.ok(preview);
    assert.match(preview, /\$ echo hi/);
  });

  test("childEnvironment removes the harness API key but keeps everything else", () => {
    const env = childEnvironment({ PATH: "/bin", FREELLMAPI_API_KEY: "secret-key", OTHER: "keep" });
    assert.equal("FREELLMAPI_API_KEY" in env, false);
    assert.equal(env.OTHER, "keep");
    assert.equal(env.PATH, "/bin");
  });

  test("detectShell respects the configured shell and buildInvocation wires it up", () => {
    assert.equal(detectShell({ shell: "cmd" }, {}, "win32").shell, "cmd");
    assert.equal(detectShell({ shell: "bash" }, {}, "linux").shell, "bash");
    const autoLinux = detectShell({ shell: "auto" }, {}, "linux").shell;
    assert.ok(autoLinux === "bash" || autoLinux === "sh");
    const autoWindows = detectShell({ shell: "auto" }, { PATH: "" }, "win32").shell;
    assert.equal(autoWindows, "powershell");

    const pwsh = buildInvocation({ shell: "powershell", command: "powershell.exe" }, "echo hi");
    assert.ok(pwsh.args.includes("-Command"));
    assert.match(pwsh.args[pwsh.args.length - 1], /echo hi/);
    assert.match(pwsh.args[pwsh.args.length - 1], /exit \$LASTEXITCODE/);

    const bash = buildInvocation({ shell: "bash", command: "bash" }, "echo hi");
    assert.deepEqual(bash.args, ["-c", "echo hi"]);
  });
});
