/* ==========================================================================
   GATEWAY TESTS  (test/gateway.test.ts)
   Starts real local HTTP servers that speak the same SSE protocol as
   FreeLLMAPI and checks that the gateway:
   - joins streamed text, reasoning and fragmented tool-call deltas
   - reads the usage chunk and the x-routed-via / x-fallback-attempts headers
   - sends the right request (stream_options, messages, headers)
   - maps failures (401, 429, 400, 500, refused, timeout, empty stream) into
     GatewayErrors, retrying at most once and only before any text arrived
   - lists models with execution_status and router flags
   ========================================================================== */

import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import type { ChatMessage } from "../src/types.ts";
import { streamChat, toOpenAIMessages, type ChatRequest } from "../src/gateway/chat.ts";
import { Gateway } from "../src/gateway/client.ts";
import { GatewayError } from "../src/gateway/errors.ts";
import { makeConfig } from "./helpers.ts";

// ------------------------------------------------------------ test server

interface CapturedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

type Handler = (request: CapturedRequest, res: http.ServerResponse) => void | Promise<void>;

interface TestServer {
  baseUrl: string;
  requests: CapturedRequest[];
  close(): Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startServer(handler: Handler): Promise<TestServer> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const captured: CapturedRequest = {
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(captured);
      Promise.resolve()
        .then(() => handler(captured, res))
        .catch(() => {
          try {
            if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "test handler failed" } }));
          } catch {
            // response already gone
          }
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function withServer<T>(handler: Handler, run: (server: TestServer) => Promise<T>): Promise<T> {
  const server = await startServer(handler);
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

const COMPLETION_ID = "chatcmpl-test-1";

function openStream(res: http.ServerResponse, headers: Record<string, string> = {}): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "close",
    ...headers,
  });
}

function sendData(res: http.ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null, model = "resolved-model"): Record<string, unknown> {
  return {
    id: COMPLETION_ID,
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function usageChunk(prompt: number, completion: number, total: number, model = "resolved-model"): Record<string, unknown> {
  return {
    id: COMPLETION_ID,
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model,
    choices: [],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total },
  };
}

function endStream(res: http.ServerResponse): void {
  res.write("data: [DONE]\n\n");
  res.end();
}

function gatewayFor(baseUrl: string, overrides: Parameters<typeof makeConfig>[0] = {}): Gateway {
  return new Gateway(makeConfig({ baseUrl, apiKey: "test-key", ...overrides }));
}

/** A base URL pointing at a port that was open a moment ago and is now closed. */
async function refusedBaseUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/v1`;
}

function expectGatewayError(kind: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof GatewayError, `expected GatewayError, got ${String(error)}`);
    assert.equal(error.kind, kind);
    return true;
  };
}

// ------------------------------------------------------- toOpenAIMessages

describe("toOpenAIMessages", () => {
  test("converts every internal message role into the SDK shape", () => {
    const calls = [{ id: "call_1", name: "read", arguments: '{"filePath":"a.ts"}' }];
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "plain answer" },
      { role: "assistant", content: "", toolCalls: calls },
      { role: "assistant", content: "let me look", toolCalls: calls },
      { role: "tool", toolCallId: "call_1", name: "read", content: "file body" },
    ];
    const converted = toOpenAIMessages(messages);
    assert.deepEqual(converted[0], { role: "system", content: "sys" });
    assert.deepEqual(converted[1], { role: "user", content: "hi" });
    assert.deepEqual(converted[2], { role: "assistant", content: "plain answer" });
    assert.deepEqual(converted[3], {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"filePath":"a.ts"}' } }],
    });
    assert.deepEqual(converted[4], {
      role: "assistant",
      content: "let me look",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"filePath":"a.ts"}' } }],
    });
    assert.deepEqual(converted[5], { role: "tool", tool_call_id: "call_1", content: "file body" });
  });
});

// -------------------------------------------------------------- streaming

describe("streamChat over real HTTP/SSE", () => {
  test("joins streamed text, reasoning and fragmented tool calls, and reads usage + headers", async () => {
    await withServer(
      (_request, res) => {
        openStream(res, { "x-routed-via": "provider/model-x", "x-fallback-attempts": "2" });
        sendData(res, chunk({ role: "assistant", reasoning_content: "think " }));
        sendData(res, chunk({ reasoning: "more" }));
        sendData(res, chunk({ content: "Hel" }));
        sendData(res, chunk({ content: "lo" }));
        sendData(res, chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read", arguments: "" } }] }));
        sendData(res, chunk({ tool_calls: [{ index: 0, function: { arguments: '{"filePath":' } }] }));
        sendData(res, chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] }));
        sendData(res, chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "gl" } }] }));
        sendData(res, chunk({ tool_calls: [{ index: 1, function: { name: "ob", arguments: '{"pattern":"*.ts"}' } }] }));
        sendData(res, chunk({}, "tool_calls"));
        sendData(res, usageChunk(11, 7, 18));
        endStream(res);
      },
      async (server) => {
        const gateway = gatewayFor(server.baseUrl);
        const textDeltas: string[] = [];
        const reasoningDeltas: string[] = [];
        const messages: ChatMessage[] = [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
          { role: "assistant", content: "", toolCalls: [{ id: "old", name: "read", arguments: "{}" }] },
          { role: "tool", toolCallId: "old", content: "done" },
        ];
        const tools = [
          {
            type: "function" as const,
            function: { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
          },
        ];

        const result = await gateway.streamChat({
          model: "req-model",
          messages,
          tools,
          temperature: 0.2,
          onText: (delta) => textDeltas.push(delta),
          onReasoning: (delta) => reasoningDeltas.push(delta),
        });

        assert.equal(result.text, "Hello");
        assert.equal(result.reasoning, "think more");
        assert.deepEqual(textDeltas, ["Hel", "lo"]);
        assert.deepEqual(reasoningDeltas, ["think ", "more"]);
        assert.deepEqual(result.toolCalls, [
          { id: "call_a", name: "read", arguments: '{"filePath":"a.ts"}' },
          { id: "call_b", name: "glob", arguments: '{"pattern":"*.ts"}' },
        ]);
        assert.equal(result.finishReason, "tool_calls");
        assert.deepEqual(result.usage, { promptTokens: 11, completionTokens: 7, totalTokens: 18 });
        assert.equal(result.routedVia, "provider/model-x");
        assert.equal(result.fallbackAttempts, "2");
        assert.equal(result.model, "resolved-model");
        assert.ok(result.latencyMs >= 0);

        // ---- what Harness sent to the gateway
        assert.equal(server.requests.length, 1);
        const request = server.requests[0];
        assert.equal(request.method, "POST");
        assert.equal(request.path, "/v1/chat/completions");
        assert.equal(request.headers.authorization, "Bearer test-key");
        assert.equal(request.headers["x-freellm-task-type"], "code");
        assert.match(String(request.headers["content-type"]), /application\/json/);

        const body = JSON.parse(request.body) as Record<string, unknown>;
        assert.equal(body.model, "req-model");
        assert.equal(body.stream, true);
        assert.deepEqual(body.stream_options, { include_usage: true });
        assert.equal(body.temperature, 0.2);
        assert.equal((body.tools as unknown[]).length, 1);
        const sent = body.messages as Record<string, unknown>[];
        assert.equal(sent.length, 4);
        assert.deepEqual(sent[0], { role: "system", content: "sys" });
        assert.deepEqual(sent[2], {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "old", type: "function", function: { name: "read", arguments: "{}" } }],
        });
        assert.deepEqual(sent[3], { role: "tool", tool_call_id: "old", content: "done" });
      },
    );
  });

  test("handles a plain text stream with no usage chunk, no tools and no routing headers", async () => {
    await withServer(
      (_request, res) => {
        openStream(res);
        sendData(res, chunk({ content: "Just " }));
        sendData(res, chunk({ content: "text." }));
        sendData(res, chunk({}, "stop"));
        endStream(res);
      },
      async (server) => {
        const result = await gatewayFor(server.baseUrl).streamChat({
          model: "some-model",
          messages: [{ role: "user", content: "hello" }],
        });
        assert.equal(result.text, "Just text.");
        assert.equal(result.reasoning, "");
        assert.deepEqual(result.toolCalls, []);
        assert.equal(result.finishReason, "stop");
        assert.equal(result.usage, null);
        assert.equal(result.routedVia, null);
        assert.equal(result.fallbackAttempts, null);
        assert.equal(result.model, "resolved-model");

        const body = JSON.parse(server.requests[0].body) as Record<string, unknown>;
        assert.equal("tools" in body, false, "no tools key should be sent when no tools are offered");
      },
    );
  });

  test("invents an id and defaults empty arguments for a tool call that lacks them", async () => {
    await withServer(
      (_request, res) => {
        openStream(res);
        sendData(res, chunk({ tool_calls: [{ index: 0, function: { name: "read" } }] }));
        sendData(res, chunk({}, "tool_calls"));
        endStream(res);
      },
      async (server) => {
        const result = await gatewayFor(server.baseUrl).streamChat({
          model: "some-model",
          messages: [{ role: "user", content: "read something" }],
        });
        assert.equal(result.toolCalls.length, 1);
        assert.match(result.toolCalls[0].id, /^call_/);
        assert.equal(result.toolCalls[0].name, "read");
        assert.equal(result.toolCalls[0].arguments, "{}");
      },
    );
  });

  test("keeps tool call order by index even when fragments arrive interleaved", async () => {
    await withServer(
      (_request, res) => {
        openStream(res);
        sendData(res, chunk({ tool_calls: [{ index: 2, id: "c2", function: { name: "third", arguments: "{" } }] }));
        sendData(res, chunk({ tool_calls: [{ index: 0, id: "c0", function: { name: "first", arguments: "{" } }] }));
        sendData(res, chunk({ tool_calls: [{ index: 1, id: "c1", function: { name: "second", arguments: "{" } }] }));
        sendData(res, chunk({ tool_calls: [{ index: 2, function: { arguments: "}" } }] }));
        sendData(res, chunk({ tool_calls: [{ index: 0, function: { arguments: "}" } }] }));
        sendData(res, chunk({ tool_calls: [{ index: 1, function: { arguments: "}" } }] }));
        sendData(res, chunk({}, "tool_calls"));
        endStream(res);
      },
      async (server) => {
        const result = await gatewayFor(server.baseUrl).streamChat({
          model: "some-model",
          messages: [{ role: "user", content: "three tools" }],
        });
        assert.deepEqual(
          result.toolCalls.map((call) => call.name),
          ["first", "second", "third"],
        );
        assert.deepEqual(
          result.toolCalls.map((call) => call.arguments),
          ["{}", "{}", "{}"],
        );
      },
    );
  });
});

// --------------------------------------------------- failures and retries

describe("streamChat error handling", () => {
  test("maps 401 to an auth error with setup advice", async () => {
    await withServer(
      (_request, res) => {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key", type: "authentication_error" } }));
      },
      async (server) => {
        await assert.rejects(
          gatewayFor(server.baseUrl).streamChat({ model: "m", messages: [{ role: "user", content: "hi" }] }),
          (error: unknown) => {
            expectGatewayError("auth")(error);
            const gatewayError = error as GatewayError;
            assert.equal(gatewayError.status, 401);
            assert.match(gatewayError.message, /rejected the API key/);
            assert.match(gatewayError.message, /harness init/);
            return true;
          },
        );
        assert.equal(server.requests.length, 1, "auth errors must not be retried");
      },
    );
  });

  test("maps 429 to rate_limit and 400 to bad_request without retrying", async () => {
    let mode: "429" | "400" = "429";
    await withServer(
      (_request, res) => {
        res.writeHead(mode === "429" ? 429 : 400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: mode === "429" ? "Too many requests" : "Unknown model" } }));
      },
      async (server) => {
        const gateway = gatewayFor(server.baseUrl);
        await assert.rejects(
          gateway.streamChat({ model: "m", messages: [{ role: "user", content: "hi" }] }),
          expectGatewayError("rate_limit"),
        );
        assert.equal(server.requests.length, 1);

        mode = "400";
        await assert.rejects(
          gateway.streamChat({ model: "m", messages: [{ role: "user", content: "hi" }] }),
          (error: unknown) => {
            expectGatewayError("bad_request")(error);
            assert.match((error as GatewayError).message, /Unknown model/);
            return true;
          },
        );
        assert.equal(server.requests.length, 2);
      },
    );
  });

  test("retries once when the server fails before any text, then succeeds", async () => {
    let calls = 0;
    await withServer(
      (_request, res) => {
        calls++;
        if (calls === 1) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "upstream unavailable" } }));
          return;
        }
        openStream(res);
        sendData(res, chunk({ content: "Recovered" }));
        sendData(res, chunk({}, "stop"));
        endStream(res);
      },
      async (server) => {
        const result = await gatewayFor(server.baseUrl).streamChat({
          model: "m",
          messages: [{ role: "user", content: "hi" }],
        });
        assert.equal(result.text, "Recovered");
        assert.equal(server.requests.length, 2);
      },
    );
  });

  test("gives up after one retry when the server keeps failing", async () => {
    await withServer(
      (_request, res) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "server exploded" } }));
      },
      async (server) => {
        await assert.rejects(
          gatewayFor(server.baseUrl).streamChat({ model: "m", messages: [{ role: "user", content: "hi" }] }),
          (error: unknown) => {
            expectGatewayError("server")(error);
            const gatewayError = error as GatewayError;
            assert.equal(gatewayError.status, 500);
            assert.equal(gatewayError.retryable, true);
            assert.match(gatewayError.message, /server exploded/);
            return true;
          },
        );
        assert.equal(server.requests.length, 2, "expected exactly one retry");
      },
    );
  });

  test("does not retry once text has already been shown to the user", async () => {
    await withServer(
      async (_request, res) => {
        openStream(res);
        sendData(res, chunk({ content: "partial answer" }));
        await delay(40);
        res.destroy(); // drop the connection mid-stream
      },
      async (server) => {
        let sawText = false;
        await assert.rejects(
          gatewayFor(server.baseUrl).streamChat({
            model: "m",
            messages: [{ role: "user", content: "hi" }],
            onText: () => {
              sawText = true;
            },
          }),
          (error: unknown) => error instanceof GatewayError,
        );
        assert.equal(sawText, true, "the first text fragment should have arrived before the drop");
        assert.equal(server.requests.length, 1, "a stream that already emitted text must not be retried");
      },
    );
  });

  test("retries an empty stream once, then reports it as a server error", async () => {
    await withServer(
      (_request, res) => {
        openStream(res);
        res.end("data: [DONE]\n\n"); // no chunks at all
      },
      async (server) => {
        await assert.rejects(
          gatewayFor(server.baseUrl).streamChat({ model: "m", messages: [{ role: "user", content: "hi" }] }),
          (error: unknown) => {
            expectGatewayError("server")(error);
            assert.match((error as GatewayError).message, /empty stream/);
            return true;
          },
        );
        assert.equal(server.requests.length, 2, "an empty stream is retried exactly once");
      },
    );
  });

  test("first-token timeout aborts a gateway that never answers", async () => {
    await withServer(
      () => {
        // Accept the request and never write anything.
      },
      async (server) => {
        const started = Date.now();
        await assert.rejects(
          gatewayFor(server.baseUrl, { firstTokenTimeoutMs: 150 }).streamChat({
            model: "m",
            messages: [{ role: "user", content: "hi" }],
          }),
          (error: unknown) => {
            expectGatewayError("timeout")(error);
            assert.match((error as GatewayError).message, /sent nothing/);
            assert.equal((error as GatewayError).retryable, false);
            return true;
          },
        );
        assert.ok(Date.now() - started < 5000);
        assert.equal(server.requests.length, 1);
      },
    );
  });

  test("idle timeout aborts a stream that stalls after the first chunk", async () => {
    await withServer(
      (_request, res) => {
        openStream(res);
        sendData(res, chunk({ content: "first" }));
        // then silence forever
      },
      async (server) => {
        const deltas: string[] = [];
        await assert.rejects(
          gatewayFor(server.baseUrl, { idleTimeoutMs: 150 }).streamChat({
            model: "m",
            messages: [{ role: "user", content: "hi" }],
            onText: (delta) => deltas.push(delta),
          }),
          (error: unknown) => {
            expectGatewayError("timeout")(error);
            assert.match((error as GatewayError).message, /stopped sending data/);
            return true;
          },
        );
        assert.deepEqual(deltas, ["first"]);
        assert.equal(server.requests.length, 1);
      },
    );
  });

  test("an already-aborted signal stops before any request is sent", async () => {
    await withServer(
      (_request, res) => {
        openStream(res);
        endStream(res);
      },
      async (server) => {
        const controller = new AbortController();
        controller.abort();
        await assert.rejects(
          gatewayFor(server.baseUrl).streamChat({
            model: "m",
            messages: [{ role: "user", content: "hi" }],
            signal: controller.signal,
          }),
          expectGatewayError("aborted"),
        );
        assert.equal(server.requests.length, 0);
      },
    );
  });

  test("aborting mid-stream raises an aborted error", async () => {
    await withServer(
      (_request, res) => {
        openStream(res);
        sendData(res, chunk({ content: "start" }));
        // keep the stream open
      },
      async (server) => {
        const controller = new AbortController();
        const request: ChatRequest = {
          model: "m",
          messages: [{ role: "user", content: "hi" }],
          signal: controller.signal,
          onText: () => controller.abort(),
        };
        await assert.rejects(gatewayFor(server.baseUrl).streamChat(request), expectGatewayError("aborted"));
      },
    );
  });

  test("a refused connection becomes an offline error", async () => {
    const gateway = gatewayFor(await refusedBaseUrl());
    await assert.rejects(
      gateway.streamChat({ model: "m", messages: [{ role: "user", content: "hi" }] }),
      (error: unknown) => {
        expectGatewayError("offline")(error);
        assert.match((error as GatewayError).message, /Is FreeLLMAPI running/);
        return true;
      },
    );
  });
});

// --------------------------------------------------------------- listModels

describe("Gateway.listModels", () => {
  test("maps execution_status, router entries and context length", async () => {
    await withServer(
      (request, res) => {
        assert.equal(request.method, "GET");
        assert.equal(request.path, "/v1/models");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "auto", object: "model" },
              { id: "auto:coding", object: "model", execution_status: "ready" },
              { id: "fusion", object: "model", execution_status: "ready" },
              { id: "provider/model-a", object: "model", execution_status: "ready", context_length: 128000, owned_by: "provider-a" },
              { id: "provider/model-b", object: "model", execution_status: "unavailable" },
              { id: "provider/model-c", object: "model", top_provider: { context_length: 32000 } },
              { id: "provider/model-d", object: "model", name: "Model D", available: true },
              { id: "provider/model-e", object: "model", available: false },
              { id: "provider/model-f", object: "model", execution_status: "needsKey", available: true },
              { id: "" },
              "not-an-object",
            ],
          }),
        );
      },
      async (server) => {
        const models = await gatewayFor(server.baseUrl).listModels();
        assert.deepEqual(
          models.map((model) => model.id),
          [
            "auto",
            "auto:coding",
            "fusion",
            "provider/model-a",
            "provider/model-b",
            "provider/model-c",
            "provider/model-d",
            "provider/model-e",
            "provider/model-f",
          ],
        );
        const byId = new Map(models.map((model) => [model.id, model]));
        assert.deepEqual(byId.get("auto"), { id: "auto", ready: true, router: true });
        assert.equal(byId.get("auto:coding")?.router, true);
        assert.equal(byId.get("fusion")?.router, true);
        assert.equal(byId.get("provider/model-a")?.router, false);
        assert.equal(byId.get("provider/model-a")?.ready, true);
        assert.equal(byId.get("provider/model-a")?.contextLength, 128000);
        assert.equal(byId.get("provider/model-a")?.provider, "provider-a");
        assert.equal(byId.get("provider/model-b")?.ready, false);
        assert.equal(byId.get("provider/model-c")?.ready, true);
        assert.equal(byId.get("provider/model-c")?.contextLength, 32000);
        // Newer FreeLLMAPI builds send a friendly name and an `available` flag
        // instead of execution_status for some entries.
        assert.equal(byId.get("provider/model-d")?.ready, true);
        assert.equal(byId.get("provider/model-d")?.name, "Model D");
        assert.equal(byId.get("provider/model-e")?.ready, false);
        assert.equal(byId.get("provider/model-f")?.ready, false);

        const request = server.requests[0];
        assert.equal(request.headers.authorization, "Bearer test-key");
        assert.match(String(request.headers.accept), /application\/json/);
      },
    );
  });

  test("a 401 from /models becomes an auth error", async () => {
    await withServer(
      (_request, res) => {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad key" } }));
      },
      async (server) => {
        await assert.rejects(gatewayFor(server.baseUrl).listModels(), (error: unknown) => {
          expectGatewayError("auth")(error);
          const gatewayError = error as GatewayError;
          assert.equal(gatewayError.status, 401);
          assert.match(gatewayError.message, /rejected the API key/);
          return true;
        });
      },
    );
  });

  test("a 500 from /models becomes a server error that includes the gateway's message", async () => {
    await withServer(
      (_request, res) => {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "router crashed" } }));
      },
      async (server) => {
        await assert.rejects(gatewayFor(server.baseUrl).listModels(), (error: unknown) => {
          expectGatewayError("server")(error);
          const gatewayError = error as GatewayError;
          assert.equal(gatewayError.status, 502);
          assert.match(gatewayError.message, /router crashed/);
          return true;
        });
      },
    );
  });

  test("a refused connection becomes an offline error", async () => {
    await assert.rejects(gatewayFor(await refusedBaseUrl()).listModels(), (error: unknown) => {
      expectGatewayError("offline")(error);
      assert.match((error as GatewayError).message, /Is FreeLLMAPI running/);
      return true;
    });
  });
});

describe("streamChat direct call", () => {
  test("streamChat() can be called without the Gateway wrapper", async () => {
    await withServer(
      (_request, res) => {
        openStream(res);
        sendData(res, chunk({ content: "direct" }));
        sendData(res, chunk({}, "stop"));
        endStream(res);
      },
      async (server) => {
        const gateway = gatewayFor(server.baseUrl);
        const result = await streamChat(gateway.client, gateway.config, {
          model: "m",
          messages: [{ role: "user", content: "hi" }],
        });
        assert.equal(result.text, "direct");
      },
    );
  });
});
