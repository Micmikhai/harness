/* ==========================================================================
   WEB UI TESTS  (test/web.test.ts)
   Two layers are covered here:

   1. WebRuntime — the object that connects the browser to the existing agent:
      state snapshots, running a turn, the approval handshake (allow / deny),
      session switching, models, setup and compaction. A scripted FakeProvider
      stands in for FreeLLMAPI, so nothing touches the network.

   2. The HTTP server — the access token/cookie, localhost-only Host checking,
      cross-origin POST rejection, static file whitelisting, the JSON API and
      the Server-Sent Events stream. The API key must never appear in a
      response.
   ========================================================================== */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { saveConfig } from "../src/config.ts";
import { openDatabase } from "../src/session/db.ts";
import { SessionStore } from "../src/session/store.ts";
import { maskApiKey, WebRuntime } from "../src/web/runtime.ts";
import { startWebServer, type WebServerHandle } from "../src/web/server.ts";
import { call, FakeProvider, makeConfig, makeTempDir, removeDir, type FakeReply } from "./helpers.ts";

const TEST_KEY = "sk-test-1234567890";
const LONG_MESSAGE_LIMIT = 50_000;

// ---------------------------------------------------------------- utilities

interface Harness {
  runtime: WebRuntime;
  store: SessionStore;
  provider: FakeProvider;
  project: string;
  home: string;
  cleanup(): void;
}

interface HarnessOptions {
  configured?: boolean;
  replies?: FakeReply[];
  provider?: FakeProvider;
  initialModel?: string;
  initialPlan?: boolean;
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const project = makeTempDir("harness-web-proj-");
  const home = makeTempDir("harness-web-home-");
  if (options.configured !== false) {
    saveConfig(makeConfig({ apiKey: TEST_KEY, model: "auto" }), { home });
  }

  const store = new SessionStore(openDatabase(path.join(home, "harness.db")));
  const provider = options.provider ?? new FakeProvider(options.replies ?? []);
  const runtime = new WebRuntime({
    store,
    cwd: project,
    harnessHome: home,
    version: "0.0.0-test",
    env: {},
    providerFactory: () => provider,
    initialModel: options.initialModel,
    initialPlan: options.initialPlan,
  });

  return {
    runtime,
    store,
    provider,
    project,
    home,
    cleanup(): void {
      runtime.dispose();
      store.close();
      removeDir(project);
      removeDir(home);
    },
  };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** The write tool call the fake model "asks" for in approval tests. */
function writeCall(id = "call-write", file = "note.txt", content = "hello from the web ui\n") {
  return { toolCalls: [call(id, "write", { filePath: file, content })] };
}

// ------------------------------------------------------------- web runtime

describe("web runtime", () => {
  test("maskApiKey keeps only a short prefix and suffix", () => {
    assert.equal(maskApiKey(TEST_KEY), "sk-tes…7890");
    assert.equal(maskApiKey("short"), "••••");
    assert.equal(maskApiKey("12345678"), "••••");
  });

  test("starts configured, hides the API key and creates a session", () => {
    const harness = makeHarness();
    try {
      const state = harness.runtime.state();
      assert.equal(state.configured, true);
      assert.equal(state.version, "0.0.0-test");
      assert.equal(state.cwd, harness.project);
      assert.equal(state.folderName, path.basename(harness.project));
      assert.ok(state.session, "a session should be created on startup");
      assert.equal(state.session.mode, "build");
      assert.equal(state.session.model, "auto");
      assert.equal(state.sessions.length, 1);
      assert.equal(state.entries.length, 0);
      assert.equal(state.live.running, false);
      assert.equal(state.live.pendingApproval, null);
      assert.equal(state.configInfo?.apiKeyHint, maskApiKey(TEST_KEY));
      assert.equal(JSON.stringify(state).includes(TEST_KEY), false, "the full API key must never be in state");
    } finally {
      harness.cleanup();
    }
  });

  test("runs a turn and turns stored messages into entries", async () => {
    const harness = makeHarness({ replies: [{ text: "Hello from the mock model." }] });
    try {
      const result = harness.runtime.submitTurn("hi there");
      assert.equal(result.ok, true);
      await waitFor(() => !harness.runtime.state().live.running, "the turn to finish");

      const state = harness.runtime.state();
      assert.equal(state.live.error, null);
      assert.ok(state.live.lastTurn);
      assert.equal(state.live.lastTurn.steps, 1);
      assert.deepEqual(
        state.entries.map((entry) => entry.kind),
        ["user", "assistant"],
      );
      const assistant = state.entries[1];
      assert.equal(assistant.kind, "assistant");
      if (assistant.kind === "assistant") assert.match(assistant.text, /Hello from the mock model/);
      assert.equal(state.session?.messageCount, 2);
      assert.equal(harness.store.getMessages(state.session!.id).length, 2);
    } finally {
      harness.cleanup();
    }
  });

  test("asks for approval before a write and allows it", async () => {
    const harness = makeHarness({ replies: [writeCall(), { text: "Saved the note." }] });
    try {
      assert.equal(harness.runtime.submitTurn("write a note").ok, true);
      await waitFor(() => harness.runtime.state().live.pendingApproval !== null, "the approval request");

      const pending = harness.runtime.state().live.pendingApproval;
      assert.ok(pending);
      assert.equal(pending.request.kind, "tool");
      assert.equal(pending.request.toolName, "write");
      assert.match(pending.request.title, /note\.txt/);
      assert.ok(pending.request.preview && pending.request.preview.length > 0, "the diff preview should be shown");

      const answer = harness.runtime.resolveApproval(pending.id, "allow");
      assert.equal(answer.ok, true);
      await waitFor(() => !harness.runtime.state().live.running, "the turn to finish");

      assert.equal(readFileSync(path.join(harness.project, "note.txt"), "utf8"), "hello from the web ui\n");
      const state = harness.runtime.state();
      assert.equal(state.live.pendingApproval, null);
      const withTool = state.entries.find(
        (entry) => entry.kind === "assistant" && entry.tools.some((tool) => tool.id === "call-write"),
      );
      assert.ok(withTool, "the assistant message that asked for the write should keep its tool card");
      if (withTool && withTool.kind === "assistant") {
        const card = withTool.tools.find((tool) => tool.id === "call-write");
        assert.equal(card?.status, "ok");
        assert.match(card?.content ?? "", /note\.txt|hello from the web ui/);
      }
      assert.equal(
        state.entries.some((entry) => entry.kind === "assistant" && entry.text.includes("Saved")),
        true,
      );
    } finally {
      harness.cleanup();
    }
  });

  test("denies a write and leaves the file untouched", async () => {
    const harness = makeHarness({ replies: [writeCall("call-denied"), { text: "Understood, no changes." }] });
    try {
      assert.equal(harness.runtime.submitTurn("write a note").ok, true);
      await waitFor(() => harness.runtime.state().live.pendingApproval !== null, "the approval request");
      const pending = harness.runtime.state().live.pendingApproval!;

      assert.equal(harness.runtime.resolveApproval(pending.id, "deny").ok, true);
      await waitFor(() => !harness.runtime.state().live.running, "the turn to finish");

      assert.equal(existsSync(path.join(harness.project, "note.txt")), false, "a denied write must not touch disk");
      const state = harness.runtime.state();
      const card = state.entries
        .flatMap((entry) => (entry.kind === "assistant" ? entry.tools : []))
        .find((tool) => tool.id === "call-denied");
      assert.ok(card);
      assert.equal(card?.status, "denied");
    } finally {
      harness.cleanup();
    }
  });

  test("refuses a second turn, mode change or model change while running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = new FakeProvider([
      async () => {
        await gate;
        return { text: "finished" };
      },
    ]);
    const harness = makeHarness({ provider });
    try {
      assert.equal(harness.runtime.submitTurn("first").ok, true);
      await waitFor(() => harness.runtime.state().live.running, "the turn to start");

      const second = harness.runtime.submitTurn("second");
      assert.equal(second.ok, false);
      if (!second.ok) assert.equal(second.status, 409);

      const mode = harness.runtime.setMode("plan");
      assert.equal(mode.ok, false);
      if (!mode.ok) assert.equal(mode.status, 409);

      const model = harness.runtime.setModel("auto:coding");
      assert.equal(model.ok, false);
      if (!model.ok) assert.equal(model.status, 409);

      release();
      await waitFor(() => !harness.runtime.state().live.running, "the turn to finish");
      const finished = harness.runtime.state();
      assert.equal(finished.live.lastTurn?.reason, "complete");
      assert.equal(finished.live.lastTurn?.steps, 1);
      assert.equal(
        finished.entries.some((entry) => entry.kind === "assistant" && entry.text.includes("finished")),
        true,
      );
    } finally {
      release();
      harness.cleanup();
    }
  });

  test("validates messages, modes and model names", async () => {
    const harness = makeHarness({ replies: [{ text: "ok" }] });
    try {
      const empty = harness.runtime.submitTurn("   ");
      assert.equal(empty.ok, false);
      if (!empty.ok) assert.equal(empty.status, 400);

      const huge = harness.runtime.submitTurn("x".repeat(LONG_MESSAGE_LIMIT + 1));
      assert.equal(huge.ok, false);
      if (!huge.ok) assert.equal(huge.status, 400);

      const badMode = harness.runtime.setMode("turbo");
      assert.equal(badMode.ok, false);
      if (!badMode.ok) assert.equal(badMode.status, 400);

      const spacedModel = harness.runtime.setModel("two words");
      assert.equal(spacedModel.ok, false);
      if (!spacedModel.ok) assert.equal(spacedModel.status, 400);

      assert.equal(harness.runtime.setMode("plan").ok, true);
      assert.equal(harness.runtime.state().session?.mode, "plan");
      assert.equal(harness.runtime.setModel("auto:coding").ok, true);
      assert.equal(harness.runtime.state().session?.model, "auto:coding");
    } finally {
      harness.cleanup();
    }
  });

  test("creates and switches sessions, but only inside this folder", () => {
    const harness = makeHarness();
    const other = makeTempDir("harness-web-other-");
    try {
      const first = harness.runtime.state().session!.id;
      const created = harness.runtime.newSession({ mode: "plan" });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      assert.notEqual(created.sessionId, first);
      assert.equal(harness.runtime.state().session?.mode, "plan");
      assert.equal(harness.runtime.state().sessions.length, 2);

      const foreign = harness.store.createSession({ cwd: other, model: "auto", mode: "build" });
      const rejected = harness.runtime.selectSession(foreign.id);
      assert.equal(rejected.ok, false);
      if (!rejected.ok) assert.equal(rejected.status, 404);

      assert.equal(harness.runtime.selectSession(first).ok, true);
      assert.equal(harness.runtime.state().session?.id, first);
    } finally {
      removeDir(other);
      harness.cleanup();
    }
  });

  test("lists models from the provider", async () => {
    const provider = new FakeProvider([]);
    provider.modelList.push(
      { id: "auto", ready: true, router: true, contextLength: 64_000, provider: "mock" },
      { id: "mock-coder", ready: false, router: false },
    );
    const harness = makeHarness({ provider });
    try {
      const result = await harness.runtime.listModels();
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.models.length, 2);
      assert.deepEqual(result.models[0], {
        id: "auto",
        ready: true,
        router: true,
        contextLength: 64_000,
        provider: "mock",
      });
    } finally {
      harness.cleanup();
    }
  });

  test("setup saves the config and starts working", () => {
    const harness = makeHarness({ configured: false });
    try {
      assert.equal(harness.runtime.state().configured, false);
      // First run is not an error: the setup screen explains what to do.
      assert.equal(harness.runtime.state().setupError, undefined);
      assert.equal(harness.runtime.submitTurn("hello").ok, false);

      const invalid = harness.runtime.setup({ baseUrl: "not a url", apiKey: "sk-live-1234567890", model: "auto" });
      assert.equal(invalid.ok, false);
      if (!invalid.ok) assert.equal(invalid.status, 400);

      const spacedKey = harness.runtime.setup({
        baseUrl: "http://127.0.0.1:3001/v1",
        apiKey: "sk live 123",
        model: "auto",
      });
      assert.equal(spacedKey.ok, false);

      const saved = harness.runtime.setup({
        baseUrl: "http://127.0.0.1:3001/v1",
        apiKey: "sk-live-1234567890",
        model: "auto:coding",
      });
      assert.equal(saved.ok, true);
      assert.equal(harness.runtime.state().configured, true);
      assert.equal(harness.runtime.state().session?.model, "auto:coding");

      const written = JSON.parse(readFileSync(path.join(harness.home, "config.json"), "utf8")) as Record<string, unknown>;
      assert.equal(written.apiKey, "sk-live-1234567890");
      assert.equal(written.baseUrl, "http://127.0.0.1:3001/v1");
      assert.equal(written.model, "auto:coding");
    } finally {
      harness.cleanup();
    }
  });

  test("compacts a conversation and reports nothing to undo", async () => {
    const harness = makeHarness({ replies: [{ text: "Hi." }, { text: "Summary: the user said hi." }] });
    try {
      assert.equal(harness.runtime.submitTurn("hello").ok, true);
      await waitFor(() => !harness.runtime.state().live.running, "the turn to finish");

      const compacted = await harness.runtime.compact();
      assert.equal(compacted.ok, true, compacted.ok ? "" : compacted.error);
      if (compacted.ok) assert.match(compacted.message, /Compacted 2 messages/);
      assert.equal(harness.runtime.state().session?.summaryActive, true);

      const undone = await harness.runtime.undo();
      assert.equal(undone.ok, true);
      if (undone.ok) assert.equal(undone.undone, null);
    } finally {
      harness.cleanup();
    }
  });
});

// -------------------------------------------------------------- web server

const TOKEN = "test-token-abcdefghijklmnop";
const COOKIE = `harness_token=${TOKEN}`;

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawRequest(
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string | number>; body?: string },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: options.headers,
        // A fresh socket per request: the oversized-body test deliberately makes
        // the server hang up before the client finishes writing, which would
        // poison a keep-alive socket for the next request.
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.on("error", reject);
    if (options.body !== undefined) request.end(options.body);
    else request.end();
  });
}

describe("web server", () => {
  let harness: Harness;
  let server: WebServerHandle;

  before(async () => {
    harness = makeHarness({ replies: [{ text: "Server hello." }] });
    server = await startWebServer({ runtime: harness.runtime, port: 0, token: TOKEN });
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.equal(server.tokenUrl, `${server.url}?token=${TOKEN}`);
  });

  after(async () => {
    await server.close();
    harness.cleanup();
  });

  /** POST helper that fills in the content length for us. */
  function post(
    pathname: string,
    body: string,
    headers: Record<string, string | number> = {},
  ): Promise<RawResponse> {
    return rawRequest(server.port, {
      method: "POST",
      path: pathname,
      headers: { cookie: COOKIE, "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
      body,
    });
  }

  test("refuses requests without the access cookie", async () => {
    const page = await rawRequest(server.port, { path: "/" });
    assert.equal(page.status, 401);
    assert.match(page.body, /access token/i);

    const api = await rawRequest(server.port, { path: "/api/state" });
    assert.equal(api.status, 401);
  });

  test("exchanges the one-time token for an HttpOnly cookie", async () => {
    const wrong = await rawRequest(server.port, { path: "/?token=nope" });
    assert.equal(wrong.status, 401);

    const good = await rawRequest(server.port, { path: `/?token=${TOKEN}` });
    assert.equal(good.status, 303);
    assert.equal(good.headers.location, "/");
    const cookie = String(good.headers["set-cookie"] ?? "");
    assert.match(cookie, /harness_token=/);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
  });

  test("serves the UI with a strict content security policy", async () => {
    const page = await rawRequest(server.port, { path: "/", headers: { cookie: COOKIE } });
    assert.equal(page.status, 200);
    assert.match(String(page.headers["content-type"]), /text\/html/);
    const csp = String(page.headers["content-security-policy"] ?? "");
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(page.body, /Harness/);

    const script = await rawRequest(server.port, { path: "/app.js", headers: { cookie: COOKIE } });
    assert.equal(script.status, 200);
    assert.match(String(script.headers["content-type"]), /javascript/);

    const styles = await rawRequest(server.port, { path: "/styles.css", headers: { cookie: COOKIE } });
    assert.equal(styles.status, 200);
    assert.match(String(styles.headers["content-type"]), /text\/css/);

    for (const pathname of ["/package.json", "/../package.json", "/%2e%2e/package.json", "/src/cli.ts"]) {
      const blocked = await rawRequest(server.port, { path: pathname, headers: { cookie: COOKIE } });
      assert.equal(blocked.status, 404, `${pathname} must not be served`);
    }
  });

  test("rejects non-localhost Host headers", async () => {
    const response = await rawRequest(server.port, {
      path: "/",
      headers: { cookie: COOKIE, host: `evil.example:${server.port}` },
    });
    assert.equal(response.status, 421);
    assert.match(response.body, /localhost/);
  });

  test("rejects cross-origin and non-JSON POST requests", async () => {
    const plain = await rawRequest(server.port, {
      method: "POST",
      path: "/api/mode",
      headers: { cookie: COOKIE, "content-type": "text/plain", "content-length": Buffer.byteLength('{"mode":1}') },
      body: '{"mode":1}',
    });
    assert.equal(plain.status, 415);

    const crossOrigin = await post("/api/mode", '{"mode":"plan"}', { origin: "http://evil.example" });
    assert.equal(crossOrigin.status, 403);

    const sameOrigin = await post("/api/mode", '{"mode":"build"}', { origin: server.url.replace(/\/$/, "") });
    assert.equal(sameOrigin.status, 200);
    assert.match(sameOrigin.body, /"ok":true/);
  });

  test("serves state without the API key and runs a turn through the API", async () => {
    const before = await rawRequest(server.port, { path: "/api/state", headers: { cookie: COOKIE } });
    assert.equal(before.status, 200);
    assert.equal(before.body.includes(TEST_KEY), false, "the API key must never reach the browser");
    assert.match(before.body, /"configured":true/);

    const turn = await post("/api/turn", JSON.stringify({ text: "hello from the browser" }));
    assert.equal(turn.status, 200);
    assert.match(turn.body, /"ok":true/);

    await waitFor(() => {
      const state = harness.runtime.state();
      return !state.live.running && state.entries.some((entry) => entry.kind === "assistant");
    }, "the API turn to finish");

    const afterState = await rawRequest(server.port, { path: "/api/state", headers: { cookie: COOKIE } });
    assert.match(afterState.body, /Server hello\./);
  });

  test("streams state snapshots over Server-Sent Events", async () => {
    const controller = new AbortController();
    try {
      const response = await fetch(`${server.url}api/events`, {
        headers: { cookie: COOKIE, accept: "text/event-stream" },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      assert.match(String(response.headers.get("content-type")), /text\/event-stream/);
      const reader = response.body!.getReader();
      const first = await reader.read();
      const text = new TextDecoder().decode(first.value);
      assert.match(text, /event: state/);
      assert.match(text, /"configured":true/);
      await reader.cancel();
    } finally {
      controller.abort();
    }
  });

  test("rejects unknown approvals and oversized bodies", async () => {
    const missing = await post("/api/approval", JSON.stringify({ id: "nope", decision: "allow" }));
    assert.equal(missing.status, 404);

    const badDecision = await post("/api/approval", JSON.stringify({ id: "nope", decision: "maybe" }));
    assert.equal(badDecision.status, 400);

    const huge = await rawRequest(server.port, {
      method: "POST",
      path: "/api/turn",
      headers: { cookie: COOKIE, "content-type": "application/json", "content-length": 600_000 },
      body: "{}",
    });
    assert.equal(huge.status, 413);
  });

  test("unknown API routes answer 404 JSON", async () => {
    const response = await rawRequest(server.port, { path: "/api/nope", headers: { cookie: COOKIE } });
    assert.equal(response.status, 404);
    assert.match(response.body, /"ok":false/);
  });

  test("close() releases the port", async () => {
    const closing = await startWebServer({ runtime: harness.runtime, port: 0, token: TOKEN });
    await closing.close();
    await assert.rejects(
      () => fetch(closing.url, { headers: { cookie: COOKIE } }),
      "a closed server should refuse connections",
    );
  });
});
