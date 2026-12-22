/* ==========================================================================
   TEST HELPERS  (test/helpers.ts)
   Small shared utilities for the test files:
   - build a valid config without touching ~/.harness
   - make throw-away project folders and clean them up
   - build a ToolContext for calling tools directly in tests
   - a scripted fake model provider so agent-loop tests do not need a server
   ========================================================================== */

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { configSchema, type HarnessConfig } from "../src/config.ts";
import type { ChatRequest, ChatResult } from "../src/gateway/chat.ts";
import type { ChatProvider, GatewayModel } from "../src/gateway/client.ts";
import { realProjectRoot } from "../src/tools/paths.ts";
import type { ToolContext } from "../src/tools/types.ts";
import type { Mode, TodoItem } from "../src/types.ts";

/** A complete, valid config that points at a port nothing listens on. */
export function makeConfig(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  const base = configSchema.parse({
    apiKey: "test-key",
    baseUrl: "http://127.0.0.1:9/v1",
    model: "mock-model",
  });
  return { ...base, ...overrides };
}

/** Create a unique temporary project folder and return its real path. */
export function makeTempDir(prefix = "harness-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  return realProjectRoot(dir);
}

/** Remove a temporary folder, retrying briefly in case a file is still open. */
export function removeDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows can keep a handle for a moment; leaving a temp folder is harmless.
  }
}

/** Build a ToolContext for calling a tool directly. */
export function makeToolContext(root: string, overrides: Partial<ToolContext> = {}): ToolContext {
  const readFiles = overrides.readFiles ?? new Set<string>();
  const todos: TodoItem[] = overrides.todos ?? [];
  let mode: Mode = "build";
  const ctx: ToolContext = {
    cwd: root,
    config: makeConfig(),
    signal: new AbortController().signal,
    readFiles,
    todos,
    getMode: () => mode,
    switchMode: async () => ({ ok: true, message: "switched" }),
    snapshotFile: async () => {},
    ...overrides,
  };
  return ctx;
}

/** A ToolContext that records every snapshotFile() call (and really stores bytes). */
export function makeSnapshotContext(root: string): { ctx: ToolContext; snapshots: string[] } {
  const snapshots: string[] = [];
  const ctx = makeToolContext(root, {
    snapshotFile: async (absPath: string) => {
      snapshots.push(absPath);
    },
  });
  return { ctx, snapshots };
}

// ------------------------------------------------------------- fake provider

export type FakeReply = Partial<ChatResult> | ((request: ChatRequest) => Partial<ChatResult> | Promise<Partial<ChatResult>>);

/**
 * A ChatProvider that replays a scripted list of replies. It records every
 * request so tests can inspect what the agent actually sent to the model.
 */
export class FakeProvider implements ChatProvider {
  readonly requests: ChatRequest[] = [];
  private readonly replies: FakeReply[];
  readonly modelList: GatewayModel[] = [];

  constructor(replies: FakeReply[]) {
    this.replies = [...replies];
  }

  async streamChat(request: ChatRequest): Promise<ChatResult> {
    this.requests.push(request);
    const next = this.replies.shift();
    if (!next) throw new Error("FakeProvider: no scripted reply left for this request");
    const partial = typeof next === "function" ? await next(request) : next;
    const reply = normalizeReply(partial, request);
    // Replay streaming callbacks so the UI events are exercised too.
    if (reply.reasoning.length > 0) request.onReasoning?.(reply.reasoning);
    if (reply.text.length > 0) request.onText?.(reply.text);
    return reply;
  }

  async listModels(): Promise<GatewayModel[]> {
    return this.modelList;
  }
}

function normalizeReply(partial: Partial<ChatResult>, request: ChatRequest): ChatResult {
  return {
    text: partial.text ?? "",
    reasoning: partial.reasoning ?? "",
    toolCalls: partial.toolCalls ?? [],
    finishReason: partial.finishReason ?? (partial.toolCalls && partial.toolCalls.length > 0 ? "tool_calls" : "stop"),
    usage: partial.usage ?? null,
    routedVia: partial.routedVia ?? null,
    fallbackAttempts: partial.fallbackAttempts ?? null,
    model: partial.model ?? request.model,
    latencyMs: partial.latencyMs ?? 1,
  };
}

/** Shorthand for a tool call in a fake reply. */
export function call(id: string, name: string, args: unknown): { id: string; name: string; arguments: string } {
  return { id, name, arguments: JSON.stringify(args) };
}
