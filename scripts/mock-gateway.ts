/* ==========================================================================
   MOCK GATEWAY  (scripts/mock-gateway.ts)
   A tiny local server that pretends to be FreeLLMAPI. It speaks the same
   HTTP API that the real gateway speaks:

     GET  /v1/models              -> list of models with execution_status
     POST /v1/chat/completions    -> Server-Sent Events stream of chunks
                                     (text, fragmented tool calls, usage)

   It exists so tests (and you) can try the whole CLI without FreeLLMAPI:
     npm run mock      -> listens on http://127.0.0.1:4010/v1 (API key: test-key)
     harness init      -> use that URL and key, model "auto"
     harness           -> chat with the mock agent

   Simple script for a user message (when tools are offered):
     "LIST"                         -> calls glob to list every file
     "TOOL:<name>:{json args}"      -> calls that tool with those arguments
     anything else                  -> a short text reply
   After a tool result comes back it answers with a short "Done..." text.

   The tests import startMockGateway() instead of running it directly.
   ========================================================================== */

import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { oneLine } from "../src/util/text.ts";

export interface MockGatewayOptions {
  host?: string;
  /** 0 lets the operating system pick a free port. */
  port?: number;
  /** Required bearer token. Default "test-key". */
  apiKey?: string;
  /** Model ids served by GET /v1/models. */
  models?: string[];
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

export interface MockGateway {
  url: string;
  port: number;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

const DEFAULT_MODELS = ["auto", "auto:coding", "auto:fast", "fusion", "mock-coder", "mock-reasoner", "mock-disabled"];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

interface MessageLike {
  role?: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: unknown;
}

interface ReplyPlan {
  text?: string;
  toolCall?: { name: string; args: string };
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
      .join("");
  }
  return "";
}

function planReply(body: Record<string, unknown>): ReplyPlan {
  const messages = Array.isArray(body.messages) ? (body.messages as MessageLike[]) : [];
  const tools = Array.isArray(body.tools)
    ? (body.tools as { function?: { name?: string } }[]).map((tool) => tool?.function?.name ?? "")
    : [];
  const model = typeof body.model === "string" ? body.model : "auto";
  const last = messages[messages.length - 1];

  if (last && last.role === "tool") {
    const text = oneLine(contentToText(last.content), 140);
    return { text: `Done. The tool returned: ${text}` };
  }

  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  const userText = contentToText(lastUser?.content);

  if (tools.length > 0) {
    const explicit = /TOOL:([a-z_]+):(\{[\s\S]*\})/.exec(userText);
    if (explicit && tools.includes(explicit[1])) {
      return { toolCall: { name: explicit[1], args: explicit[2] } };
    }
    if (/\bLIST\b/.test(userText) && tools.includes("glob")) {
      return { text: "Let me look at the files first.", toolCall: { name: "glob", args: JSON.stringify({ pattern: "**/*" }) } };
    }
  }

  const quoted = oneLine(userText, 100);
  return {
    text:
      `Mock reply from ${model}: you said "${quoted}". ` +
      "This answer comes from the local mock gateway, which streams the same way FreeLLMAPI does.",
  };
}

function splitForStream(text: string, pieces: number): string[] {
  if (text.length === 0) return [];
  const size = Math.max(1, Math.ceil(text.length / pieces));
  const out: string[] = [];
  for (let index = 0; index < text.length; index += size) out.push(text.slice(index, index + size));
  return out;
}

export async function startMockGateway(options: MockGatewayOptions = {}): Promise<MockGateway> {
  const host = options.host ?? "127.0.0.1";
  const apiKey = options.apiKey ?? "test-key";
  const modelIds = options.models ?? DEFAULT_MODELS;
  const requests: RecordedRequest[] = [];

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
    });
  });

  function authorized(req: http.IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${apiKey}`;
  }

  function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${host}`);

    if (url.pathname === "/v1/models" && req.method === "GET") {
      requests.push({ method: "GET", url: url.pathname, headers: req.headers, body: null });
      if (!authorized(req)) {
        sendJson(res, 401, { error: { message: "Invalid API key (mock gateway expects Bearer test-key)", type: "authentication_error" } });
        return;
      }
      const data = modelIds.map((id) => ({
        id,
        object: "model",
        created: 1_700_000_000,
        owned_by: id.startsWith("mock") ? "mock-provider" : "freellmapi",
        execution_status: id === "mock-disabled" ? "unavailable" : "ready",
        ...(id.startsWith("mock") ? { context_length: id === "mock-reasoner" ? 128_000 : 64_000 } : {}),
      }));
      sendJson(res, 200, { object: "list", data });
      return;
    }

    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      const raw = await readBody(req);
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        body = parsed as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: { message: "Request body must be a JSON object" } });
        return;
      }
      requests.push({ method: "POST", url: url.pathname, headers: req.headers, body });
      if (!authorized(req)) {
        sendJson(res, 401, { error: { message: "Invalid API key", type: "authentication_error" } });
        return;
      }
      await streamReply(req, res, body);
      return;
    }

    sendJson(res, 404, { error: { message: `No mock route for ${req.method ?? "GET"} ${url.pathname}` } });
  }

  async function streamReply(req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>): Promise<void> {
    const model = typeof body.model === "string" ? body.model : "auto";
    const plan = planReply(body);
    const id = `chatcmpl-mock-${randomUUID().slice(0, 8)}`;
    const created = Math.floor(Date.now() / 1000);
    const toolCallId = `call_mock_${randomUUID().slice(0, 8)}`;
    const finishReason = plan.toolCall ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 48, completion_tokens: 18, total_tokens: 66 };

    if (body.stream !== true) {
      const message: Record<string, unknown> = { role: "assistant", content: plan.text ?? null };
      if (plan.toolCall) {
        message.tool_calls = [{ id: toolCallId, type: "function", function: { name: plan.toolCall.name, arguments: plan.toolCall.args } }];
      }
      sendJson(res, 200, {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message, finish_reason: finishReason }],
        usage,
      });
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-routed-via": `mock/${model}`,
      "x-fallback-attempts": "0",
    });

    let closed = false;
    res.on("close", () => {
      closed = true;
    });

    const send = async (payload: Record<string, unknown>): Promise<void> => {
      if (closed) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const delta = (d: Record<string, unknown>, finish: string | null = null) =>
      send({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: d, finish_reason: finish }] });

    if (plan.text) {
      for (const piece of splitForStream(plan.text, 4)) {
        await delta({ content: piece });
        await delay(4);
      }
    }

    if (plan.toolCall) {
      // Tool calls arrive fragmented, exactly like real providers send them.
      await delta({ tool_calls: [{ index: 0, id: toolCallId, type: "function", function: { name: plan.toolCall.name, arguments: "" } }] });
      await delay(4);
      const args = plan.toolCall.args;
      const middle = Math.ceil(args.length / 2);
      await delta({ tool_calls: [{ index: 0, function: { arguments: args.slice(0, middle) } }] });
      await delay(4);
      await delta({ tool_calls: [{ index: 0, function: { arguments: args.slice(middle) } }] });
    }

    await delta({}, finishReason);
    await send({ id, object: "chat.completion.chunk", created, model, choices: [], usage });
    if (!closed) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
    // `req` is kept in the signature so the mock mirrors the real handler shape.
    void req;
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });

  const address = server.address() as AddressInfo;
  const port = address.port;

  return {
    url: `http://${host}:${port}/v1`,
    port,
    requests,
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

// ------------------------------------------------------------------- main

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  const resolve = (value: string) => path.resolve(value).toLowerCase();
  return resolve(entry) === resolve(fileURLToPath(import.meta.url));
})();

if (invokedDirectly) {
  const port = Number(process.argv[2] ?? process.env.MOCK_PORT ?? 4010);
  const gateway = await startMockGateway({ port });
  console.log(`Mock gateway listening at ${gateway.url}`);
  console.log('Point harness at it: base URL above, API key "test-key", model "auto".');
  console.log('Try: harness -p "LIST"   or   harness -p "hello"');
  const shutdown = () => {
    void gateway.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
