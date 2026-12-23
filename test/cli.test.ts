/* ==========================================================================
   CLI END-TO-END TESTS  (test/cli.test.ts)
   Runs the real `src/cli.ts` as a child process against the mock gateway:
   --version/--help, models, doctor, init (piped answers), and one-shot
   -p runs (plain chat, tool call, --plan, wrong key). This proves the
   pieces work together: config -> gateway -> agent loop -> tools -> SQLite.
   ========================================================================== */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startMockGateway, type MockGateway } from "../scripts/mock-gateway.ts";
import { makeTempDir, removeDir } from "./helpers.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "src", "cli.ts");

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface RunOptions {
  /** Lines written to the child's stdin (e.g. for `harness init`). */
  input?: string;
}

function runCli(args: string[], env: Record<string, string>, options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: projectRoot,
      env: { ...process.env, NO_COLOR: "1", ...env },
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out: ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    }
  });
}

describe("harness CLI (end to end against the mock gateway)", () => {
  let gateway: MockGateway;
  let home: string;
  let project: string;

  function gatewayEnv(overrides: Record<string, string> = {}): Record<string, string> {
    return {
      HARNESS_HOME: home,
      FREELLMAPI_BASE_URL: gateway.url,
      FREELLMAPI_API_KEY: "test-key",
      HARNESS_MODEL: "",
      ...overrides,
    };
  }

  before(async () => {
    gateway = await startMockGateway({ port: 0 });
    home = makeTempDir("harness-cli-home-");
    project = makeTempDir("harness-cli-proj-");
    mkdirSync(path.join(project, "src"), { recursive: true });
    writeFileSync(path.join(project, "hello.txt"), "hello from the project\n");
    writeFileSync(path.join(project, "src", "index.ts"), "export const answer = 42;\n");
  });

  after(async () => {
    await gateway.close();
    removeDir(home);
    removeDir(project);
  });

  test("--version prints the package version", async () => {
    const result = await runCli(["--version"], {});
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), "harness 0.2.0");
  });

  test("--help explains commands, options and modes", async () => {
    const result = await runCli(["--help"], {});
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Usage/);
    assert.match(result.stdout, /harness init/);
    assert.match(result.stdout, /harness doctor/);
    assert.match(result.stdout, /--continue/);
    assert.match(result.stdout, /Plan/);
  });

  test("an unknown command exits with code 2", async () => {
    const result = await runCli(["frobnicate"], {});
    assert.equal(result.code, 2);
    assert.match(result.stderr, /Unknown command "frobnicate"/);
    assert.match(result.stdout, /Usage/);
  });

  test("doctor fails cleanly when there is no config", async () => {
    const emptyHome = makeTempDir("harness-cli-empty-");
    try {
      const result = await runCli(["doctor"], {
        HARNESS_HOME: emptyHome,
        FREELLMAPI_API_KEY: "",
        FREELLMAPI_BASE_URL: "",
        HARNESS_MODEL: "",
      });
      assert.equal(result.code, 1);
      assert.match(result.stdout, /Config/);
      assert.match(result.stdout, /harness init/);
      assert.match(result.stdout, /1 check failed/);
    } finally {
      removeDir(emptyHome);
    }
  });

  test("models lists ready models from /models and marks the default", async () => {
    const result = await runCli(["models"], gatewayEnv());
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Ready models/);
    assert.match(result.stdout, /auto/);
    assert.match(result.stdout, /auto:coding/);
    assert.match(result.stdout, /mock-coder/);
    assert.match(result.stdout, /64k ctx/);
    assert.match(result.stdout, /← default/);
    assert.equal(result.stdout.includes("mock-disabled"), false, "models that are not ready must not be listed as ready");
    assert.match(result.stdout, /1 more model is listed but not ready/);
  });

  test("models reports a rejected API key with exit code 1", async () => {
    const result = await runCli(["models"], gatewayEnv({ FREELLMAPI_API_KEY: "wrong-key" }));
    assert.equal(result.code, 1);
    assert.match(result.stderr, /rejected the API key/);
  });

  test("doctor passes every check against the mock gateway", async () => {
    const result = await runCli(["doctor"], gatewayEnv());
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Node\.js/);
    assert.match(result.stdout, /Config/);
    assert.match(result.stdout, /Database/);
    assert.match(result.stdout, /Gateway/);
    assert.match(result.stdout, /Default model/);
    assert.match(result.stdout, /All checks passed\./);
    assert.equal(result.stdout.includes("test-key"), false, "doctor must mask the API key");
  });

  test("-p sends one message, prints the reply and stores the conversation", async () => {
    const promptProject = makeTempDir("harness-cli-oneshot-");
    const promptHome = makeTempDir("harness-cli-oneshot-home-");
    try {
      const env = gatewayEnv({ HARNESS_HOME: promptHome });
      const result = await runCli(["-p", "hello", "--cwd", promptProject], env);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Mock reply from auto: you said "hello"/);
      assert.match(result.stdout, /1 step/);
      assert.match(result.stdout, /── /);

      assert.ok(existsSync(path.join(promptHome, "harness.db")), "the session database should be created");
      const db = new DatabaseSync(path.join(promptHome, "harness.db"));
      try {
        const sessions = db.prepare("SELECT title, mode, model, cwd FROM sessions").all() as Record<string, unknown>[];
        assert.equal(sessions.length, 1);
        assert.equal(sessions[0].title, "hello");
        assert.equal(sessions[0].mode, "build");
        assert.equal(sessions[0].model, "auto");
        const messages = db.prepare("SELECT role, content FROM messages ORDER BY id").all() as Record<string, unknown>[];
        assert.deepEqual(
          messages.map((row) => row.role),
          ["user", "assistant"],
        );
        assert.match(String(messages[1].content), /Mock reply from auto/);
      } finally {
        db.close();
      }
    } finally {
      removeDir(promptProject);
      removeDir(promptHome);
    }
  });

  test("-p runs a tool call end to end and resumes the session with -c", async () => {
    const toolProject = makeTempDir("harness-cli-tools-");
    const toolHome = makeTempDir("harness-cli-tools-home-");
    try {
      writeFileSync(path.join(toolProject, "alpha.txt"), "alpha\n");
      writeFileSync(path.join(toolProject, "beta.txt"), "beta\n");
      const env = gatewayEnv({ HARNESS_HOME: toolHome });

      const forked = await runCli(["-p", "hello", "--cwd", toolProject], env);
      assert.equal(forked.code, 0, forked.stdout + forked.stderr);

      const listed = await runCli(["-p", "LIST", "--cwd", toolProject, "-c"], env);
      assert.equal(listed.code, 0, listed.stdout + listed.stderr);
      assert.match(listed.stdout, /Let me look at the files first\./);
      assert.match(listed.stdout, /glob/);
      assert.match(listed.stdout, /Done\. The tool returned:/);
      assert.match(listed.stdout, /alpha\.txt/);
      assert.match(listed.stdout, /2 steps/);

      const db = new DatabaseSync(path.join(toolHome, "harness.db"));
      try {
        const sessions = db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
        assert.equal(Number(sessions.n), 1, "-c should reuse the existing session");
        const auditRows = db.prepare("SELECT name, status FROM tool_calls ORDER BY id").all() as Record<string, unknown>[];
        const audit = auditRows.map((row) => [row.name, row.status]);
        assert.deepEqual(audit, [["glob", "ok"]]);
        const messages = db.prepare("SELECT role, COUNT(*) AS n FROM messages GROUP BY role ORDER BY role").all() as Record<string, unknown>[];
        const counts = Object.fromEntries(messages.map((row) => [String(row.role), Number(row.n)]));
        assert.deepEqual(counts, { assistant: 3, tool: 1, user: 2 });
      } finally {
        db.close();
      }
    } finally {
      removeDir(toolProject);
      removeDir(toolHome);
    }
  });

  test("--plan starts the session in Plan mode", async () => {
    const planProject = makeTempDir("harness-cli-plan-");
    const planHome = makeTempDir("harness-cli-plan-home-");
    try {
      const result = await runCli(["-p", "hello", "--plan", "--cwd", planProject], gatewayEnv({ HARNESS_HOME: planHome }));
      assert.equal(result.code, 0, result.stdout + result.stderr);
      const db = new DatabaseSync(path.join(planHome, "harness.db"));
      try {
        const row = db.prepare("SELECT mode FROM sessions").get() as { mode: string };
        assert.equal(row.mode, "plan");
      } finally {
        db.close();
      }
    } finally {
      removeDir(planProject);
      removeDir(planHome);
    }
  });

  test("-p with an empty message exits with code 2", async () => {
    const result = await runCli(["-p", "   "], gatewayEnv());
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--prompt needs a non-empty message/);
  });

  test("-p reports a wrong API key on stderr and exits 1", async () => {
    const result = await runCli(["-p", "hello", "--cwd", project], gatewayEnv({ FREELLMAPI_API_KEY: "wrong-key" }));
    assert.equal(result.code, 1);
    assert.match(result.stderr, /rejected the API key/);
  });

  test("init reads piped answers, saves config.json and tests the connection", async () => {
    const initHome = makeTempDir("harness-cli-init-home-");
    try {
      const result = await runCli(
        ["init"],
        {
          HARNESS_HOME: initHome,
          FREELLMAPI_API_KEY: "",
          FREELLMAPI_BASE_URL: "",
          HARNESS_MODEL: "",
        },
        { input: `${gateway.url}\ntest-key\nauto\n` },
      );
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Config saved to/);
      assert.match(result.stdout, /FreeLLMAPI is reachable: 6 models ready/);

      const saved = JSON.parse(readFileSync(path.join(initHome, "config.json"), "utf8")) as Record<string, unknown>;
      assert.equal(saved.baseUrl, gateway.url);
      assert.equal(saved.apiKey, "test-key");
      assert.equal(saved.model, "auto");
      assert.equal(saved.maxSteps, 12);

      // The saved config works for a later command.
      const doctor = await runCli(["doctor"], {
        HARNESS_HOME: initHome,
        FREELLMAPI_API_KEY: "",
        FREELLMAPI_BASE_URL: "",
        HARNESS_MODEL: "",
      });
      assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
      assert.match(doctor.stdout, /All checks passed\./);
    } finally {
      removeDir(initHome);
    }
  });
});
