/* ==========================================================================
   WEB SERVER  (src/web/server.ts)
   A tiny HTTP server for the local Harness UI. It deliberately does only a
   few things, because everything it exposes is powerful (the agent can edit
   files and run commands):

   - binds to 127.0.0.1 only
   - requires a random access token, delivered once through the URL printed
     in the terminal and then kept in an HttpOnly, SameSite=Strict cookie
   - rejects requests whose Host is not localhost (blocks DNS rebinding) and
     cross-origin POSTs (blocks CSRF)
   - serves a whitelist of static files from src/web/public (no directory traversal)
   - exposes a small JSON API and one Server-Sent Events stream
   - never sends the FreeLLMAPI API key to the browser

   The browser is only a view: the Agent, permissions, tools and SQLite stay
   exactly the same as in the terminal version.
   ========================================================================== */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { RuntimeEvent, WebResult, WebRuntime } from "./runtime.ts";

const COOKIE_NAME = "harness_token";
const MAX_BODY_BYTES = 512 * 1024;
const PUBLIC_DIR = new URL("./public/", import.meta.url);

const HTML_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

interface StaticFile {
  file: string;
  type: string;
}

const STATIC_FILES = new Map<string, StaticFile>([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/favicon.svg", { file: "favicon.svg", type: "image/svg+xml" }],
  ["/icons.js", { file: "icons.js", type: "text/javascript; charset=utf-8" }],
  ["/team.js", { file: "team.js", type: "text/javascript; charset=utf-8" }],
  ["/office.js", { file: "office.js", type: "text/javascript; charset=utf-8" }],
  ["/markdown.js", { file: "markdown.js", type: "text/javascript; charset=utf-8" }],
  ["/ui.js", { file: "ui.js", type: "text/javascript; charset=utf-8" }],
  ["/views.js", { file: "views.js", type: "text/javascript; charset=utf-8" }],
  ["/fonts/pixelify-sans.woff2", { file: "fonts/pixelify-sans.woff2", type: "font/woff2" }],
  ["/fonts/silkscreen-400.woff2", { file: "fonts/silkscreen-400.woff2", type: "font/woff2" }],
  ["/fonts/silkscreen-700.woff2", { file: "fonts/silkscreen-700.woff2", type: "font/woff2" }],
]);

export interface WebServerOptions {
  runtime: WebRuntime;
  /** Only loopback hosts are accepted. Default 127.0.0.1. */
  host?: string;
  /** 0 lets the operating system choose a free port. */
  port?: number;
  /** Override the random token (used by tests). */
  token?: string;
}

export interface WebServerHandle {
  /** http://127.0.0.1:PORT/ — needs the token cookie to work. */
  url: string;
  /** The one-time link that sets the cookie. */
  tokenUrl: string;
  token: string;
  port: number;
  close(): Promise<void>;
}

/** Compare two strings without leaking their length/contents through timing. */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function baseHeaders(): Record<string, string> {
  return {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  };
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
  const body = Buffer.from(`${text}\n`, "utf8");
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": body.length,
    ...baseHeaders(),
  });
  res.end(body);
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    ...baseHeaders(),
  });
  res.end(body);
}

function sendResult(res: http.ServerResponse, result: WebResult): void {
  if (result.ok) {
    const { ok: _ok, ...rest } = result;
    sendJson(res, 200, { ok: true, ...rest });
    return;
  }
  sendJson(res, result.status, { ok: false, error: result.error });
}

type BodyResult = { ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string };

/** Read a small JSON object body, refusing huge requests and non-object JSON. */
async function readJsonBody(req: http.IncomingMessage): Promise<BodyResult> {
  const declared = req.headers["content-length"];
  if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: "Request body is too large." };
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      tooLarge = true;
      continue;
    }
    chunks.push(buffer);
  }
  if (tooLarge) return { ok: false, status: 413, error: "Request body is too large." };

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) return { ok: true, value: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: "Body must be valid JSON." };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "Body must be a JSON object." };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

async function sendStatic(res: http.ServerResponse, pathname: string): Promise<void> {
  const entry = STATIC_FILES.get(pathname);
  if (!entry) {
    sendText(res, 404, "Not found.");
    return;
  }
  let data: Buffer;
  try {
    data = await readFile(new URL(entry.file, PUBLIC_DIR));
  } catch {
    sendText(res, 500, "The UI files could not be read. Reinstall the harness package.");
    return;
  }
  const headers: Record<string, string | number> = {
    "content-type": entry.type,
    "content-length": data.length,
    ...baseHeaders(),
  };
  if (entry.type.startsWith("text/html")) headers["content-security-policy"] = HTML_CSP;
  res.writeHead(200, headers);
  res.end(data);
}

export async function startWebServer(options: WebServerOptions): Promise<WebServerHandle> {
  const runtime = options.runtime;
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error("The Harness web UI only listens on 127.0.0.1 (localhost).");
  }
  const token = options.token ?? randomBytes(32).toString("base64url");
  if (token.length < 16) throw new Error("The web UI access token must be at least 16 characters.");

  let boundPort = 0;
  const streams = new Set<http.ServerResponse>();
  let closed = false;

  const allowedOrigins = (): string[] => [`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`];

  function authorized(req: http.IncomingMessage): boolean {
    const cookie = readCookie(req.headers.cookie, COOKIE_NAME);
    return cookie !== null && safeEqual(cookie, token);
  }

  function hostIsLocal(req: http.IncomingMessage): boolean {
    const header = req.headers.host;
    if (typeof header !== "string" || header.length === 0) return false;
    const hostname = header.replace(/:\d+$/, "").toLowerCase();
    return hostname === "127.0.0.1" || hostname === "localhost";
  }

  function sameOrigin(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin.length > 0) return allowedOrigins().includes(origin);
    const site = req.headers["sec-fetch-site"];
    if (typeof site === "string" && site !== "same-origin" && site !== "none") return false;
    return true;
  }

  function openEvents(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, {
      ...baseHeaders(),
      "content-type": "text/event-stream; charset=utf-8",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders();
    streams.add(res);

    const write = (event: string, data: unknown): void => {
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        // The browser went away; cleanup will run from the close event.
      }
    };

    write("state", runtime.state());
    const unsubscribe = runtime.subscribe((event: RuntimeEvent) => {
      if (event.type === "state") write("state", event.data);
      else write("delta", { kind: event.kind, text: event.text });
    });

    const ping = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        // ignore: close event will clean up
      }
    }, 20_000);
    ping.unref();

    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(ping);
      unsubscribe();
      streams.delete(res);
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${host}:${boundPort || 80}`);
    const pathname = url.pathname;

    // DNS-rebinding guard: only requests addressed to loopback get through.
    if (!hostIsLocal(req)) {
      sendText(res, 421, "Misdirected request: the Harness UI is only available on localhost.");
      return;
    }

    // One-time token exchange. The token then lives in an HttpOnly cookie so
    // it never appears in page URLs, history or JavaScript.
    if (pathname === "/" && req.method === "GET") {
      const provided = url.searchParams.get("token");
      if (provided !== null) {
        if (!safeEqual(provided, token)) {
          sendText(res, 401, "That access link is not valid. Open the link printed by the harness command.");
          return;
        }
        res.writeHead(303, {
          location: "/",
          "set-cookie": `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`,
          ...baseHeaders(),
        });
        res.end();
        return;
      }
      if (!authorized(req)) {
        sendText(res, 401, "Open the access link printed by the harness command (it contains the access token).");
        return;
      }
      await sendStatic(res, "/");
      return;
    }

    if (!authorized(req)) {
      sendText(res, 401, "Not authorised. Open the access link printed by the harness command.");
      return;
    }

    if (pathname === "/api/state" && req.method === "GET") {
      sendJson(res, 200, runtime.state());
      return;
    }
    if (pathname === "/api/events" && req.method === "GET") {
      openEvents(req, res);
      return;
    }
    if (pathname === "/api/models" && req.method === "GET") {
      sendResult(res, await runtime.listModels());
      return;
    }
    if (pathname === "/api/detect-gateway" && req.method === "GET") {
      sendResult(res, await runtime.detectGateway());
      return;
    }

    if (req.method === "POST") {
      if (!sameOrigin(req)) {
        sendJson(res, 403, { ok: false, error: "Cross-origin requests are not allowed." });
        return;
      }
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (!contentType.startsWith("application/json")) {
        sendJson(res, 415, { ok: false, error: "Send JSON with Content-Type: application/json." });
        return;
      }
      const body = await readJsonBody(req);
      if (!body.ok) {
        sendJson(res, body.status, { ok: false, error: body.error });
        return;
      }
      const value = body.value;

      switch (pathname) {
        case "/api/turn":
          sendResult(res, runtime.submitTurn(value.text));
          return;
        case "/api/abort":
          sendResult(res, runtime.abort());
          return;
        case "/api/approval":
          sendResult(res, runtime.resolveApproval(value.id, value.decision));
          return;
        case "/api/mode":
          sendResult(res, runtime.setMode(value.mode));
          return;
        case "/api/model":
          sendResult(res, runtime.setModel(value.model));
          return;
        case "/api/team/sync":
          sendResult(res, runtime.syncTeam(value));
          return;
        case "/api/team/assign":
          sendResult(res, runtime.assignTeamModel(value));
          return;
        case "/api/team/message":
          sendResult(res, await runtime.sendTeamMessage(value));
          return;
        case "/api/session/new":
          sendResult(res, runtime.newSession(value));
          return;
        case "/api/session/select":
          sendResult(res, runtime.selectSession(value.id));
          return;
        case "/api/compact":
          sendResult(res, await runtime.compact());
          return;
        case "/api/undo":
          sendResult(res, await runtime.undo());
          return;
        case "/api/setup":
          sendResult(res, runtime.setup(value));
          return;
        case "/api/connect-local":
          sendResult(res, await runtime.connectLocal(value));
          return;
        default:
          break;
      }
    }

    if (req.method === "GET" && STATIC_FILES.has(pathname)) {
      await sendStatic(res, pathname);
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { ok: false, error: "Unknown API route." });
      return;
    }
    sendText(res, 404, "Not found.");
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: "The Harness server hit an unexpected error." });
      } else {
        try {
          res.end();
        } catch {
          // connection already gone
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", onError);
      resolve();
    });
  });

  boundPort = (server.address() as AddressInfo).port;
  const url = `http://${host}:${boundPort}/`;
  const tokenUrl = `${url}?token=${encodeURIComponent(token)}`;

  return {
    url,
    tokenUrl,
    token,
    port: boundPort,
    close(): Promise<void> {
      if (closed) return Promise.resolve();
      closed = true;
      for (const stream of [...streams]) {
        try {
          stream.end();
        } catch {
          // already closed
        }
      }
      streams.clear();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
