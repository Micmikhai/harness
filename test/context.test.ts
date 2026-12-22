/* ==========================================================================
   CONTEXT BUILDER TESTS  (test/context.test.ts)
   Verifies the two-stage trimming: long/old tool output is shortened or
   replaced first, then whole old turns are dropped at user-message
   boundaries, and the newest user turn is always kept.
   ========================================================================== */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildModelContext,
  estimateTokens,
  OMITTED_TOOL_OUTPUT,
} from "../src/agent/context.ts";
import type { StoredMessage, MessageRole } from "../src/session/store.ts";

let nextId = 1;

function msg(role: MessageRole, content: string, extra: Partial<StoredMessage> = {}): StoredMessage {
  return {
    id: nextId++,
    sessionId: "session-1",
    role,
    content,
    toolCalls: null,
    toolCallId: null,
    toolName: null,
    reasoning: null,
    createdAt: 0,
    ...extra,
  };
}

describe("estimateTokens", () => {
  test("is roughly four characters per token", () => {
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("abcd"), 1);
    assert.equal(estimateTokens("abcde"), 2);
  });
});

describe("buildModelContext", () => {
  test("passes a short conversation through unchanged with system first", () => {
    const result = buildModelContext({
      systemPrompt: "You are a test.",
      messages: [msg("user", "hi"), msg("assistant", "hello")],
      budgetTokens: 10_000,
      maxToolResultChars: 24_000,
    });
    assert.equal(result.messages.length, 3);
    assert.deepEqual(result.messages[0], { role: "system", content: "You are a test." });
    assert.deepEqual(result.messages[1], { role: "user", content: "hi" });
    assert.deepEqual(result.messages[2], { role: "assistant", content: "hello" });
    assert.equal(result.trimmedToolOutputs, false);
    assert.equal(result.droppedMessages, false);
    assert.equal(result.droppedCount, 0);
  });

  test("carries tool calls and tool replies in the shape the SDK expects", () => {
    const calls = [{ id: "call_1", name: "read", arguments: '{"filePath":"a.ts"}' }];
    const result = buildModelContext({
      systemPrompt: "sys",
      messages: [
        msg("user", "look at a.ts"),
        msg("assistant", "", { toolCalls: calls }),
        msg("tool", "file contents", { toolCallId: "call_1", toolName: "read" }),
        msg("assistant", "I read it."),
      ],
      budgetTokens: 10_000,
      maxToolResultChars: 24_000,
    });
    assert.equal(result.messages.length, 5);
    assert.deepEqual(result.messages[2], { role: "assistant", content: "", toolCalls: calls });
    assert.deepEqual(result.messages[3], {
      role: "tool",
      toolCallId: "call_1",
      name: "read",
      content: "file contents",
    });
  });

  test("skips assistant rows that are empty and have no tool calls", () => {
    const result = buildModelContext({
      systemPrompt: "sys",
      messages: [msg("user", "hi"), msg("assistant", ""), msg("assistant", "real reply")],
      budgetTokens: 10_000,
      maxToolResultChars: 24_000,
    });
    assert.equal(result.messages.length, 3);
    assert.deepEqual(result.messages[2], { role: "assistant", content: "real reply" });
  });

  test("shortens a single over-long tool result to maxToolResultChars", () => {
    const long = "x".repeat(1000);
    const result = buildModelContext({
      systemPrompt: "sys",
      messages: [
        msg("user", "go"),
        msg("assistant", "", { toolCalls: [{ id: "c1", name: "read", arguments: "{}" }] }),
        msg("tool", long, { toolCallId: "c1", toolName: "read" }),
      ],
      budgetTokens: 100_000,
      maxToolResultChars: 300,
    });
    const toolMessage = result.messages[3];
    assert.equal(toolMessage.role, "tool");
    assert.ok(toolMessage.content.length <= 301, `still ${toolMessage.content.length} chars`);
    assert.match(toolMessage.content, /characters omitted/);
    assert.equal(result.trimmedToolOutputs, true);
    assert.equal(result.droppedMessages, false);
  });

  test("stage 1: replaces the oldest tool outputs with a placeholder before dropping anything", () => {
    const result = buildModelContext({
      systemPrompt: "S".repeat(400),
      messages: [
        msg("user", "u".repeat(200)),
        msg("assistant", "", { toolCalls: [{ id: "c1", name: "read", arguments: '{"filePath":"a.ts"}' }] }),
        msg("tool", "a".repeat(4000), { toolCallId: "c1", toolName: "read" }),
        msg("tool", "b".repeat(4000), { toolCallId: "c2", toolName: "read" }),
        msg("assistant", "done"),
      ],
      budgetTokens: 800,
      maxToolResultChars: 24_000,
    });
    assert.equal(result.droppedMessages, false);
    assert.equal(result.droppedCount, 0);
    assert.equal(result.trimmedToolOutputs, true);
    assert.equal(result.messages.length, 6);
    assert.equal(result.messages[3].role, "tool");
    assert.equal(result.messages[4].role, "tool");
    assert.equal(result.messages[3].content, OMITTED_TOOL_OUTPUT);
    assert.equal(result.messages[4].content, OMITTED_TOOL_OUTPUT);
    assert.ok(result.estimatedTokens <= 800, `estimated ${result.estimatedTokens} tokens`);
  });

  test("stage 1: keeps the newest tool output when replacing older ones is enough", () => {
    // Old output is huge, newest output is small: only the old one is dropped.
    const result = buildModelContext({
      systemPrompt: "S".repeat(200),
      messages: [
        msg("user", "older task"),
        msg("assistant", "ok"),
        msg("user", "new task"),
        msg("assistant", "", { toolCalls: [{ id: "c1", name: "read", arguments: '{"filePath":"a.ts"}' }] }),
        msg("tool", "a".repeat(5000), { toolCallId: "c1", toolName: "read" }),
        msg("assistant", "", { toolCalls: [{ id: "c2", name: "read", arguments: '{"filePath":"b.ts"}' }] }),
        msg("tool", "small newest result", { toolCallId: "c2", toolName: "read" }),
        msg("assistant", "finished"),
      ],
      budgetTokens: 760, // ~3040 chars: enough once the old output is replaced
      maxToolResultChars: 24_000,
    });
    assert.equal(result.droppedMessages, false);
    assert.equal(result.trimmedToolOutputs, true);
    const tools = result.messages.filter((message) => message.role === "tool");
    assert.equal(tools.length, 2);
    assert.equal(tools[0].content, OMITTED_TOOL_OUTPUT);
    assert.equal(tools[1].content, "small newest result");
  });

  test("stage 2: drops whole old turns at a user boundary and keeps the newest turn", () => {
    const result = buildModelContext({
      systemPrompt: "S".repeat(40),
      messages: [
        msg("user", "u".repeat(1400)),
        msg("assistant", "a".repeat(700)),
        msg("user", "v".repeat(100)),
        msg("assistant", "b".repeat(100)),
      ],
      // The budget is clamped to at least 500 tokens (2000 chars). The whole
      // transcript is ~2420 chars, and the last turn alone is only ~280.
      budgetTokens: 300,
      maxToolResultChars: 24_000,
    });
    assert.equal(result.droppedMessages, true);
    assert.equal(result.droppedCount, 2);
    assert.equal(result.messages.length, 3);
    assert.equal(result.messages[0].role, "system");
    assert.equal(result.messages[1].role, "user");
    assert.equal(result.messages[1].content, "v".repeat(100));
    assert.equal(result.messages[2].role, "assistant");
    assert.equal(result.messages[2].content, "b".repeat(100));
    assert.ok(result.estimatedTokens <= 300);
  });

  test("stage 2: never cuts between an assistant tool call and its tool reply", () => {
    const result = buildModelContext({
      systemPrompt: "S".repeat(10),
      messages: [
        msg("user", "first task ".repeat(200)),
        msg("assistant", "", { toolCalls: [{ id: "old-call", name: "read", arguments: "{}" }] }),
        msg("tool", "old result ".repeat(100), { toolCallId: "old-call", toolName: "read" }),
        msg("user", "second task"),
        msg("assistant", "", { toolCalls: [{ id: "new-call", name: "read", arguments: "{}" }] }),
        msg("tool", "new result", { toolCallId: "new-call", toolName: "read" }),
        msg("assistant", "done"),
      ],
      budgetTokens: 400,
      maxToolResultChars: 24_000,
    });
    assert.equal(result.droppedMessages, true);
    assert.equal(result.droppedCount, 3);
    const withoutSystem = result.messages.slice(1);
    assert.equal(withoutSystem[0].role, "user");
    assert.equal(withoutSystem[0].content, "second task");
    // Every tool reply still follows the assistant message that asked for it.
    assert.deepEqual(
      withoutSystem.map((message) => message.role),
      ["user", "assistant", "tool", "assistant"],
    );
    const assistant = withoutSystem[1];
    assert.equal(assistant.role, "assistant");
    assert.equal(assistant.toolCalls?.[0].id, "new-call");
    const toolReply = withoutSystem[2];
    assert.equal(toolReply.role, "tool");
    assert.equal(toolReply.toolCallId, "new-call");
  });

  test("drops all older turns but keeps the newest one even when it alone is over budget", () => {
    const result = buildModelContext({
      systemPrompt: "S".repeat(10),
      messages: [
        msg("user", "u".repeat(200)),
        msg("assistant", "a".repeat(5000)),
        msg("user", "latest question"),
        msg("assistant", "b".repeat(5000)),
      ],
      // The budget is clamped to at least 500 tokens (2000 chars), which the
      // newest turn alone exceeds. The old turn still goes; the newest stays.
      budgetTokens: 100,
      maxToolResultChars: 24_000,
    });
    assert.equal(result.droppedMessages, true);
    assert.equal(result.droppedCount, 2);
    assert.equal(result.messages.length, 3);
    assert.equal(result.messages[1].content, "latest question");
    assert.equal(result.messages[2].content, "b".repeat(5000));
    assert.ok(result.estimatedTokens > 500);
  });

  test("does not drop anything when the transcript has no user message to cut at", () => {
    const result = buildModelContext({
      systemPrompt: "S".repeat(10),
      messages: [msg("assistant", "a".repeat(4000)), msg("assistant", "b".repeat(4000))],
      budgetTokens: 500,
      maxToolResultChars: 24_000,
    });
    assert.equal(result.droppedMessages, false);
    assert.equal(result.messages.length, 3);
  });

  test("clamps tiny budgets and tool-output limits to safe minimums", () => {
    const result = buildModelContext({
      systemPrompt: "sys",
      messages: [msg("user", "hi")],
      budgetTokens: 1,
      maxToolResultChars: 1,
    });
    assert.equal(result.messages.length, 2);
    assert.ok(result.estimatedTokens >= 1);
  });
});
