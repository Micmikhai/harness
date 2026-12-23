/* ==========================================================================
   LOCAL GATEWAY TESTS  (test/local-gateway.test.ts)
   The setup screen offers a one-click "Connect FreeLLMAPI" when the desktop
   app is running on this computer. These tests cover the URL helpers, reading
   the desktop app's saved port, and the probe/detection rules. No real
   FreeLLMAPI app or network is needed: a tiny local server plays the gateway.
   ========================================================================== */

import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  detectLocalGateway,
  isLoopbackUrl,
  normalizeBaseUrl,
  readDesktopPort,
} from "../src/web/local-gateway.ts";

async function startGateway(
  respond: (res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; port: number; close(): Promise<void> }> {
  const server = http.createServer((request, res) => {
    if (request.url !== "/v1/models") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    respond(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe("local gateway helpers", () => {
  test("normalizeBaseUrl trims, keeps http(s) and drops trailing slashes", () => {
    assert.equal(normalizeBaseUrl("  http://127.0.0.1:31415/v1//  "), "http://127.0.0.1:31415/v1");
    assert.equal(normalizeBaseUrl("https://gateway.example/v1"), "https://gateway.example/v1");
    assert.equal(normalizeBaseUrl(""), null);
    assert.equal(normalizeBaseUrl("not a url"), null);
    assert.equal(normalizeBaseUrl("ftp://127.0.0.1/v1"), null);
  });

  test("isLoopbackUrl only accepts this computer", () => {
    assert.equal(isLoopbackUrl("http://127.0.0.1:31415/v1"), true);
    assert.equal(isLoopbackUrl("http://localhost:3001/v1"), true);
    assert.equal(isLoopbackUrl("http://[::1]:31415/v1"), true);
    assert.equal(isLoopbackUrl("https://gateway.example/v1"), false);
    assert.equal(isLoopbackUrl("nope"), false);
  });

  test("readDesktopPort reads the desktop app's config.json", () => {
    const appData = mkdtempSync(path.join(os.tmpdir(), "freeapi-appdata-"));
    const dir = path.join(appData, "FreeLLMAPI");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port: 45678 }), "utf8");

    assert.equal(readDesktopPort({ APPDATA: appData }), 45678);

    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ port: "nope" }), "utf8");
    assert.equal(readDesktopPort({ APPDATA: appData }), null);
  });
});

describe("detectLocalGateway", () => {
  test("recognises FreeLLMAPI from its model list", async () => {
    const gateway = await startGateway((res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            { id: "auto", object: "model", owned_by: "freellmapi", execution_status: "ready" },
            { id: "qwen3.8-flash-next", object: "model", owned_by: "freellmapi", available: true },
          ],
        }),
      );
    });
    try {
      const detection = await detectLocalGateway(
        { FREELLMAPI_BASE_URL: gateway.baseUrl },
        { ports: [] },
      );
      assert.equal(detection.found, true);
      assert.equal(detection.baseUrl, gateway.baseUrl);
      assert.equal(detection.kind, "freellmapi");
      assert.equal(detection.needsKey, false);
      assert.equal(detection.local, true);
    } finally {
      await gateway.close();
    }
  });

  test("a 401 still proves FreeLLMAPI is running but needs its key", async () => {
    const gateway = await startGateway((res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key", type: "authentication_error" } }));
    });
    try {
      const detection = await detectLocalGateway(
        { FREELLMAPI_BASE_URL: gateway.baseUrl },
        { ports: [] },
      );
      assert.equal(detection.found, true);
      assert.equal(detection.kind, "freellmapi");
      assert.equal(detection.needsKey, true);
    } finally {
      await gateway.close();
    }
  });

  test("a plain OpenAI-compatible gateway is reported as such", async () => {
    const gateway = await startGateway((res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "gpt-oss-120b", object: "model" }] }));
    });
    try {
      const detection = await detectLocalGateway(
        { FREELLMAPI_BASE_URL: gateway.baseUrl },
        { ports: [] },
      );
      assert.equal(detection.found, true);
      assert.equal(detection.kind, "openai-compatible");
    } finally {
      await gateway.close();
    }
  });

  test("nothing listening means no gateway", async () => {
    const detection = await detectLocalGateway(
      { FREELLMAPI_BASE_URL: "http://127.0.0.1:9/v1" },
      { ports: [] },
    );
    assert.equal(detection.found, false);
    assert.equal(detection.baseUrl, null);
    assert.equal(detection.kind, null);
  });

  test("loopbackOnly skips remote gateways", async () => {
    const detection = await detectLocalGateway(
      { FREELLMAPI_BASE_URL: "https://gateway.example/v1" },
      { ports: [], loopbackOnly: true },
    );
    assert.equal(detection.found, false);
  });
});
