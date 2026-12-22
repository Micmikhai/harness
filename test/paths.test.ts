/* ==========================================================================
   PATH SAFETY TESTS  (test/paths.test.ts)
   Checks the project-folder jail, the secrets-file filter and the glob
   matcher used by the glob/grep tools.
   ========================================================================== */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { matchGlob } from "../src/tools/walk.ts";
import {
  isInside,
  isSecretPath,
  PathError,
  realProjectRoot,
  resolveInJail,
} from "../src/tools/paths.ts";
import { makeTempDir, removeDir } from "./helpers.ts";

describe("isInside", () => {
  test("accepts the root itself and paths below it", () => {
    assert.equal(isInside("C:\\work\\proj", "C:\\work\\proj"), true);
    assert.equal(isInside("C:\\work\\proj", "C:\\work\\proj\\src\\a.ts"), true);
    assert.equal(isInside("/work/proj", "/work/proj/src"), true);
  });

  test("rejects parent folders and sibling folders with a common prefix", () => {
    assert.equal(isInside("C:\\work\\proj", "C:\\work\\proj2"), false);
    assert.equal(isInside("C:\\work\\proj", "C:\\work"), false);
    assert.equal(isInside("/work/proj", "/work/proj-evil/a"), false);
    assert.equal(isInside("/work/proj", "/etc/passwd"), false);
  });
});

describe("resolveInJail", () => {
  let root: string;

  before(() => {
    root = makeTempDir("harness-paths-");
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "app.ts"), "export const x = 1;\n");
  });

  after(() => removeDir(root));

  test("resolves a relative path inside the project", () => {
    const resolved = resolveInJail(root, "src/app.ts");
    assert.equal(resolved.rel, "src/app.ts");
    assert.equal(resolved.abs, path.join(root, "src", "app.ts"));
  });

  test("normalises '..' that stays inside the project", () => {
    const resolved = resolveInJail(root, "src/../src/app.ts");
    assert.equal(resolved.rel, "src/app.ts");
  });

  test("allows a path that does not exist yet (new file)", () => {
    const resolved = resolveInJail(root, "src/new/deep/file.ts");
    assert.equal(resolved.rel, "src/new/deep/file.ts");
    assert.ok(resolved.abs.startsWith(root));
  });

  test("accepts an absolute path inside the project", () => {
    const resolved = resolveInJail(root, path.join(root, "src", "app.ts"));
    assert.equal(resolved.rel, "src/app.ts");
  });

  test("rejects ../ escapes", () => {
    assert.throws(() => resolveInJail(root, "../outside.txt"), PathError);
    assert.throws(() => resolveInJail(root, "src/../../outside.txt"), PathError);
    assert.throws(() => resolveInJail(root, "..\\outside.txt"), PathError);
  });

  test("rejects absolute paths outside the project", () => {
    const outside = path.resolve(root, "..");
    assert.throws(() => resolveInJail(root, outside), /outside the project folder/);
  });

  test("rejects empty paths and NUL bytes", () => {
    assert.throws(() => resolveInJail(root, ""), PathError);
    assert.throws(() => resolveInJail(root, "   "), PathError);
    assert.throws(() => resolveInJail(root, "src/app.ts\0.txt"), /NUL/);
  });

  test("realProjectRoot returns an absolute path", () => {
    assert.equal(realProjectRoot(root), root);
    assert.ok(path.isAbsolute(realProjectRoot(".")));
  });
});

describe("isSecretPath", () => {
  test("flags common secrets files", () => {
    for (const name of [
      ".env",
      ".env.local",
      ".env.production",
      "config/.env",
      ".npmrc",
      ".netrc",
      ".git-credentials",
      "id_rsa",
      "id_ed25519.pub",
      "certs/server.key",
      "certs/server.pem",
      "keys/app.p12",
      "credentials.json",
      "config/credentials.yaml",
      "secrets.json",
      ".ssh/id_rsa",
      ".aws/credentials",
      "service-account-prod.json",
    ]) {
      assert.equal(isSecretPath(name), true, `${name} should be treated as a secret`);
    }
  });

  test("does not flag ordinary source files with similar names", () => {
    for (const name of [
      "src/env.ts",
      "src/environment.ts",
      "src/keyboard.ts",
      "src/secret-santa.ts",
      "docs/credentials.md",
      "src/keys.ts",
      "package.json",
      "src/app.ts",
    ]) {
      assert.equal(isSecretPath(name), false, `${name} should be readable`);
    }
  });
});

describe("matchGlob", () => {
  test("supports recursive double-star patterns", () => {
    assert.equal(matchGlob("src/app.ts", "src/**/*.ts"), true);
    assert.equal(matchGlob("src/deep/nested/app.ts", "src/**/*.ts"), true);
    assert.equal(matchGlob("test/app.ts", "src/**/*.ts"), false);
  });

  test("a bare file pattern matches at any depth", () => {
    assert.equal(matchGlob("src/app.ts", "*.ts"), true);
    assert.equal(matchGlob("app.ts", "*.ts"), true);
    assert.equal(matchGlob("src/app.js", "*.ts"), false);
  });

  test("single star stays inside one folder", () => {
    assert.equal(matchGlob("src/app.ts", "src/*.ts"), true);
    assert.equal(matchGlob("src/deep/app.ts", "src/*.ts"), false);
  });

  test("supports brace alternatives and backslashes", () => {
    assert.equal(matchGlob("a.ts", "{a,b}.ts"), true);
    assert.equal(matchGlob("b.ts", "{a,b}.ts"), true);
    assert.equal(matchGlob("c.ts", "{a,b}.ts"), false);
    assert.equal(matchGlob("src/app.ts", "src\\*.ts"), true);
    assert.equal(matchGlob("src/app.ts", "./src/*.ts"), true);
  });

  test("a pattern ending with / matches everything below it", () => {
    assert.equal(matchGlob("src/a/b.ts", "src/"), true);
    assert.equal(matchGlob("other/a.ts", "src/"), false);
  });

  test("rejects empty or junk patterns instead of throwing", () => {
    assert.equal(matchGlob("src/app.ts", ""), false);
    assert.equal(matchGlob("src/app.ts", "   "), false);
    assert.equal(matchGlob("src/app.ts", "[unclosed"), false);
  });
});
