/* ==========================================================================
   AGENT LOOP TESTS  (test/loop.test.ts)
   Drives the real Agent class with a scripted FakeProvider (no HTTP), so we
   can check the full turn lifecycle:
   - plain answers, titles, usage and events
   - read -> edit with approval, snapshots and /undo
   - blocked edits (not read yet), denied edits, "always" approvals
   - Plan mode filtering and switch_mode confirmation rules
   - step limit, argument validation errors, unknown tools
   - aborting before a turn, during streaming and during an approval
   - todowrite persistence, context-budget notices and /compact
   ========================================================================== */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { Agent, describeToolCall } from "../src/agent/loop.ts";
import type { AgentEvent } from "../src/agent/events.ts";
import type { HarnessConfig } from "../src/config.ts";
import { GatewayError } from "../src/gateway/errors.ts";
import type { ChatResult } from "../src/gateway/chat.ts";
import { openDatabase } from "../src/session/db.ts";
import { SessionStore } from "../src/session/store.ts";
import type { ApprovalAsker, ApprovalRequest } from "../src/tools/types.ts";
import type { Mode } from "../src/types.ts";
import { call, FakeProvider, makeConfig, makeTempDir, removeDir, type FakeReply } from "./helpers.ts";

const TOOL_MESSAGE_PLACEHOLDER = "[Skipped: the user stopped the turn before this tool ran.]";

interface SetupOptions {
  mode?: Mode;
  maxSteps?: number;
  replies: FakeReply[];
  ask?: ApprovalAsker;
  config?: Partial<HarnessConfig>;
}

interface Harness {
  root: string;
  store: SessionStore;
  provider: FakeProvider;
  events: AgentEvent[];
  asks: ApprovalRequest[];
  agent: Agent;
  cleanup(): void;
}

let openHarnesses: Harness[] = [];

async function setup(options: SetupOptions): Promise<Harness> {
  const root = makeTempDir("harness-loop-");
  const store = new SessionStore(openDatabase(":memory:"));
  const session = store.createSession({ cwd: root, model: "mock-model", mode: options.mode ?? "build" });
  const provider = new FakeProvider(options.replies);
  const events: AgentEvent[] = [];
  const asks: ApprovalRequest[] = [];
  const ask: ApprovalAsker = async (request, signal) => {
    asks.push(request);
    return options.ask ? options.ask(request, signal) : "allow";
  };
  const config = makeConfig({ maxSteps: options.maxSteps ?? 12, ...options.config });
  const agent = new Agent({
    provider,
    store,
    config,
    sessionId: session.id,
    cwd: root,
    harnessHome: path.join(root, ".harness"),
    ask,
    emit: (event) => events.push(event),
  });
  const harness: Harness = {
    root,
    store,
    provider,
    events,
    asks,
    agent,
    cleanup() {
      store.close();
      removeDir(root);
    },
  };
  openHarnesses.push(harness);
  return harness;
}

afterEach(() => {
  for (const harness of openHarnesses) harness.cleanup();
  openHarnesses = [];
});

function eventTypes(events: AgentEvent[]): string[] {
  return events.map((event) => event.type);
}

describe("Agent basics", () => {
  test("a plain question streams one reply and records usage, title and events", async () => {
    const h = await setup({
      replies: [
        {
          text: "Hello there.",
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          routedVia: "provider/model-x",
          model: "resolved-model",
        },
      ],
    });
    const controller = new AbortController();
    const result = await h.agent.runTurn("hi", controller.signal);

    assert.equal(result.reason, "complete");
    assert.equal(result.steps, 1);
    assert.deepEqual(result.usage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    assert.equal(result.routedVia, "provider/model-x");
    assert.equal(result.model, "resolved-model");
    assert.equal(result.contextDropped, false);
    assert.ok(result.durationMs >= 0);

    assert.deepEqual(eventTypes(h.events), ["step_start", "text_delta", "text_end", "usage", "turn_end"]);
    const textDelta = h.events.find((event) => event.type === "text_delta");
    assert.equal(textDelta?.type === "text_delta" ? textDelta.text : null, "Hello there.");
    const usageEvent = h.events.find((event) => event.type === "usage");
    assert.equal(usageEvent?.type === "usage" ? usageEvent.routedVia : null, "provider/model-x");
    const turnEnd = h.events[h.events.length - 1];
    assert.equal(turnEnd.type, "turn_end");
    assert.deepEqual(turnEnd.type === "turn_end" ? turnEnd.result : null, result);

    const session = h.store.getSession(h.agent.sessionId);
    assert.equal(session?.title, "hi");
    assert.deepEqual(h.store.sessionUsage(h.agent.sessionId), { promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    assert.deepEqual(
      h.store.getMessages(h.agent.sessionId).map((message) => [message.role, message.content]),
      [
        ["user", "hi"],
        ["assistant", "Hello there."],
      ],
    );

    assert.equal(h.provider.requests.length, 1);
    const request = h.provider.requests[0];
    assert.equal(request.model, "mock-model");
    assert.equal(request.temperature, 0.2);
    assert.equal(request.messages.length, 2);
    assert.equal(request.messages[0].role, "system");
    assert.match(request.messages[0].content, /## Current mode: BUILD/);
    assert.ok(request.messages[0].content.includes(h.root));
    assert.deepEqual(request.messages[1], { role: "user", content: "hi" });
    const offered = (request.tools ?? []).map((definition) => definition.function.name);
    for (const name of ["read", "glob", "grep", "edit", "write", "bash", "todowrite", "switch_mode"]) {
      assert.ok(offered.includes(name), `build mode should offer ${name}`);
    }
  });

  test("the session title comes from the first user message and is not overwritten", async () => {
    const h = await setup({ replies: [{ text: "First" }, { text: "Second" }] });
    const controller = new AbortController();
    await h.agent.runTurn("Fix the bug in app.ts", controller.signal);
    assert.equal(h.store.getSession(h.agent.sessionId)?.title, "Fix the bug in app.ts");
    await h.agent.runTurn("and also the tests please", controller.signal);
    assert.equal(h.store.getSession(h.agent.sessionId)?.title, "Fix the bug in app.ts");
    assert.equal(h.store.getMessageCount(h.agent.sessionId), 4);
  });

  test("setModel and setMode persist to the session", async () => {
    const h = await setup({ replies: [] });
    h.agent.setModel("auto:coding");
    assert.equal(h.store.getSession(h.agent.sessionId)?.model, "auto:coding");
    assert.equal(h.agent.setMode("plan"), true);
    assert.equal(h.agent.setMode("plan"), false);
    assert.equal(h.store.getSession(h.agent.sessionId)?.mode, "plan");
    assert.equal(h.agent.mode, "plan");
    const change = h.events.find((event) => event.type === "mode_change");
    assert.deepEqual(change, { type: "mode_change", from: "build", to: "plan", by: "user" });
  });
});

describe("Tool calls and approvals", () => {
  test("read then edit asks once, edits the file, and /undo restores it", async () => {
    const h = await setup({
      replies: [
        { text: "Let me read it.", toolCalls: [call("c1", "read", { filePath: "app.ts" })] },
        { toolCalls: [call("c2", "edit", { filePath: "app.ts", oldString: "const x = 1;", newString: "const x = 2;" })] },
        { text: "Changed x to 2." },
      ],
    });
    const appPath = path.join(h.root, "app.ts");
    writeFileSync(appPath, "const x = 1;\nconst y = 2;\n");
    const controller = new AbortController();

    const result = await h.agent.runTurn("change x from 1 to 2 in app.ts", controller.signal);

    assert.equal(result.reason, "complete");
    assert.equal(result.steps, 3);
    assert.equal(readFileSync(appPath, "utf8"), "const x = 2;\nconst y = 2;\n");

    // Approval: only the edit asked; read ran automatically.
    assert.equal(h.asks.length, 1);
    const ask = h.asks[0];
    assert.equal(ask.kind, "tool");
    assert.equal(ask.toolName, "edit");
    assert.equal(ask.title, "edit app.ts");
    assert.equal(ask.question, "Allow edit?");
    assert.match(ask.preview ?? "", /-const x = 1;/);
    assert.match(ask.preview ?? "", /\+const x = 2;/);

    // Events for both tools.
    const starts = h.events.filter((event) => event.type === "tool_start");
    assert.deepEqual(starts.map((event) => event.title), ["read app.ts", "edit app.ts"]);
    const ends = h.events.filter((event) => event.type === "tool_end");
    assert.equal(ends.length, 2);
    assert.equal(ends[0].ok, true);
    assert.equal(ends[0].summary, "2 of 2 lines");
    assert.equal(ends[1].ok, true);
    assert.match(ends[1].summary, /edited app\.ts \(\+1 -1\)/);

    // Stored transcript: every tool call has its reply.
    const messages = h.store.getMessages(h.agent.sessionId);
    assert.deepEqual(
      messages.map((message) => message.role),
      ["user", "assistant", "tool", "assistant", "tool", "assistant"],
    );
    assert.equal(messages[1].toolCalls?.[0].id, "c1");
    assert.equal(messages[2].toolCallId, "c1");
    assert.equal(messages[2].toolName, "read");
    assert.match(messages[2].content, /app\.ts · 2 lines/);
    assert.equal(messages[3].toolCalls?.[0].id, "c2");
    assert.equal(messages[4].toolCallId, "c2");
    assert.match(messages[4].content, /Edited app\.ts/);
    assert.equal(messages[5].content, "Changed x to 2.");

    // Audit log.
    const audit = h.store.db.prepare("SELECT name, status FROM tool_calls ORDER BY id").all() as {
      name: string;
      status: string;
    }[];
    assert.deepEqual(
      audit.map((row) => [row.name, row.status]),
      [
        ["read", "ok"],
        ["edit", "ok"],
      ],
    );

    // What the model saw on step 3: the tool result for the edit.
    const lastRequest = h.provider.requests[2];
    // system + user + assistant(call) + tool + assistant(call) + tool
    assert.equal(lastRequest.messages.length, 6);
    const toolReply = lastRequest.messages[5];
    assert.equal(toolReply.role, "tool");
    assert.match(toolReply.role === "tool" ? toolReply.content : "", /Edited app\.ts/);

    // /undo puts the file back and records that it was restored.
    const undone = await h.agent.undo();
    assert.ok(undone);
    assert.deepEqual(undone.restored, [appPath]);
    assert.deepEqual(undone.deleted, []);
    assert.equal(readFileSync(appPath, "utf8"), "const x = 1;\nconst y = 2;\n");
    assert.equal(await h.agent.undo(), null);
  });

  test("an edit of a file that was not read is blocked before asking the user", async () => {
    const h = await setup({
      replies: [
        { toolCalls: [call("c1", "edit", { filePath: "app.ts", oldString: "const x = 1;", newString: "const x = 2;" })] },
        { text: "I need to read the file first." },
      ],
    });
    const appPath = path.join(h.root, "app.ts");
    writeFileSync(appPath, "const x = 1;\n");

    const result = await h.agent.runTurn("edit app.ts", new AbortController().signal);

    assert.equal(result.reason, "complete");
    assert.equal(result.steps, 2);
    assert.equal(h.asks.length, 0, "the user must not be asked to approve an impossible edit");
    assert.equal(readFileSync(appPath, "utf8"), "const x = 1;\n");
    const toolMessage = h.store.getMessages(h.agent.sessionId).find((message) => message.role === "tool");
    assert.match(toolMessage?.content ?? "", /must read app\.ts with the read tool before editing/i);
    const end = h.events.find((event) => event.type === "tool_end");
    assert.equal(end?.type === "tool_end" ? end.ok : true, false);
    const audit = h.store.db.prepare("SELECT status FROM tool_calls").get() as { status: string };
    assert.equal(audit.status, "blocked");
    assert.equal(await h.agent.undo(), null);
  });

  test("a denied edit is not applied, does not retry, and is reported to the model", async () => {
    const h = await setup({
      ask: async () => "deny",
      replies: [
        { toolCalls: [call("c1", "read", { filePath: "app.ts" })] },
        { toolCalls: [call("c2", "edit", { filePath: "app.ts", oldString: "const x = 1;", newString: "const x = 2;" })] },
        { text: "Okay, I will not change it." },
      ],
    });
    const appPath = path.join(h.root, "app.ts");
    writeFileSync(appPath, "const x = 1;\n");

    const result = await h.agent.runTurn("edit app.ts", new AbortController().signal);

    assert.equal(result.reason, "complete");
    assert.equal(h.asks.length, 1);
    assert.equal(readFileSync(appPath, "utf8"), "const x = 1;\n");
    const toolMessages = h.store.getMessages(h.agent.sessionId).filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 2);
    assert.match(toolMessages[1].content, /The user denied this action/);
    const audit = h.store.db.prepare("SELECT status FROM tool_calls WHERE name = 'edit'").get() as { status: string };
    assert.equal(audit.status, "denied");
    assert.equal(await h.agent.undo(), null, "a denied edit must not leave a snapshot");
  });

  test("answering 'always' lets the same tool run again without asking", async () => {
    const h = await setup({
      ask: async () => "always",
      replies: [
        { toolCalls: [call("c1", "read", { filePath: "app.ts" })] },
        { toolCalls: [call("c2", "edit", { filePath: "app.ts", oldString: "const x = 1;", newString: "const x = 2;" })] },
        { toolCalls: [call("c3", "edit", { filePath: "app.ts", oldString: "const x = 2;", newString: "const x = 3;" })] },
        { text: "Done." },
      ],
    });
    const appPath = path.join(h.root, "app.ts");
    writeFileSync(appPath, "const x = 1;\nconst y = 2;\n");

    const result = await h.agent.runTurn("make x 3", new AbortController().signal);

    assert.equal(result.reason, "complete");
    assert.equal(result.steps, 4);
    assert.equal(h.asks.length, 1, "only the first edit should ask");
    assert.equal(readFileSync(appPath, "utf8"), "const x = 3;\nconst y = 2;\n");
    assert.deepEqual(h.agent.gate.sessionAllowedTools(), ["edit"]);
  });

  test("bad JSON and invalid arguments are returned to the model without running anything", async () => {
    const h = await setup({
      replies: [
        {
          toolCalls: [
            { id: "c1", name: "read", arguments: "{not json" },
            { id: "c2", name: "read", arguments: '{"limit":5}' },
          ],
        },
        { text: "Sorry, let me fix the arguments." },
      ],
    });

    const result = await h.agent.runTurn("read something", new AbortController().signal);

    assert.equal(result.reason, "complete");
    assert.equal(result.steps, 2);
    assert.equal(h.asks.length, 0);
    const toolMessages = h.store.getMessages(h.agent.sessionId).filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 2);
    assert.match(toolMessages[0].content, /not valid JSON/);
    assert.match(toolMessages[1].content, /Invalid arguments for read/);
    assert.match(toolMessages[1].content, /filePath/);
    const audit = h.store.db.prepare("SELECT status FROM tool_calls ORDER BY id").all() as { status: string }[];
    assert.deepEqual(
      audit.map((row) => row.status),
      ["error", "error"],
    );
    // The model still gets a second chance after the errors.
    assert.equal(h.provider.requests.length, 2);
  });

  test("an unknown tool name is reported back to the model", async () => {
    const h = await setup({
      replies: [
        { toolCalls: [{ id: "c1", name: "delete_everything", arguments: "{}" }] },
        { text: "I cannot do that." },
      ],
    });
    const result = await h.agent.runTurn("delete everything", new AbortController().signal);
    assert.equal(result.reason, "complete");
    const toolMessage = h.store.getMessages(h.agent.sessionId).find((message) => message.role === "tool");
    assert.match(toolMessage?.content ?? "", /Unknown tool "delete_everything"/);
    assert.match(toolMessage?.content ?? "", /read/);
    assert.equal(h.asks.length, 0);
  });
});

describe("Plan/Build modes", () => {
  test("Plan mode offers only read-only tools and refuses edit if the model asks anyway", async () => {
    const h = await setup({
      mode: "plan",
      replies: [
        { toolCalls: [call("c1", "edit", { filePath: "app.ts", oldString: "const x = 1;", newString: "const x = 2;" })] },
        { text: "I can only plan in this mode." },
      ],
    });
    const appPath = path.join(h.root, "app.ts");
    writeFileSync(appPath, "const x = 1;\n");

    const result = await h.agent.runTurn("change app.ts", new AbortController().signal);

    assert.equal(result.reason, "complete");
    assert.equal(result.steps, 2);
    const offered = (h.provider.requests[0].tools ?? []).map((definition) => definition.function.name);
    assert.deepEqual(offered, ["read", "glob", "grep", "todowrite", "switch_mode"]);
    assert.match(h.provider.requests[0].messages[0].content, /## Current mode: PLAN/);
    assert.equal(h.asks.length, 0, "plan mode must never reach the approval prompt");
    assert.equal(readFileSync(appPath, "utf8"), "const x = 1;\n");
    const toolMessage = h.store.getMessages(h.agent.sessionId).find((message) => message.role === "tool");
    assert.match(toolMessage?.content ?? "", /not available in PLAN mode/);
    assert.equal(h.agent.mode, "plan");
  });

  test("Build -> Plan via switch_mode happens immediately without asking", async () => {
    const h = await setup({
      replies: [
        {
          text: "Sure, planning first.",
          toolCalls: [call("c1", "switch_mode", { mode: "plan", reason: "The user asked for a plan first." })],
        },
        { text: "Here is the plan." },
      ],
    });

    const result = await h.agent.runTurn("plan this first, don't change anything", new AbortController().signal);

    assert.equal(result.reason, "complete");
    assert.equal(result.steps, 2);
    assert.equal(h.asks.length, 0, "Build -> Plan must not ask for confirmation");
    assert.equal(h.agent.mode, "plan");
    assert.equal(h.store.getSession(h.agent.sessionId)?.mode, "plan");
    assert.deepEqual(
      h.events.find((event) => event.type === "mode_change"),
      { type: "mode_change", from: "build", to: "plan", by: "agent" },
    );
    const toolMessage = h.store.getMessages(h.agent.sessionId).find((message) => message.role === "tool");
    assert.match(toolMessage?.content ?? "", /Switched to PLAN mode/);
    const secondOffered = (h.provider.requests[1].tools ?? []).map((definition) => definition.function.name);
    assert.equal(secondOffered.includes("edit"), false);
    assert.equal(secondOffered.includes("bash"), false);
    assert.match(h.provider.requests[1].messages[0].content, /## Current mode: PLAN/);
  });

  test("Plan -> Build via switch_mode asks first, and a refusal keeps Plan mode", async () => {
    const h = await setup({
      mode: "plan",
      ask: async () => "deny",
      replies: [
        { toolCalls: [call("c1", "switch_mode", { mode: "build", reason: "The user said go ahead." })] },
        { text: "Understood, staying in plan mode." },
      ],
    });

    const result = await h.agent.runTurn("go ahead and implement it", new AbortController().signal);

    assert.equal(result.reason, "complete");
    assert.equal(result.steps, 2);
    assert.equal(h.asks.length, 1);
    const ask = h.asks[0];
    assert.equal(ask.kind, "mode");
    assert.equal(ask.title, "Switch from Plan to Build mode");
    assert.match(ask.preview ?? "", /The user said go ahead\./);
    assert.match(ask.question, /Switch to Build mode\?/);
    assert.equal(h.agent.mode, "plan");
    assert.equal(h.store.getSession(h.agent.sessionId)?.mode, "plan");
    assert.equal(h.events.some((event) => event.type === "mode_change"), false);
    const toolMessage = h.store.getMessages(h.agent.sessionId).find((message) => message.role === "tool");
    assert.match(toolMessage?.content ?? "", /did not confirm switching to build mode/);
    const secondOffered = (h.provider.requests[1].tools ?? []).map((definition) => definition.function.name);
    assert.equal(secondOffered.includes("edit"), false);
  });

  test("Plan -> Build switches after the user confirms", async () => {
    const h = await setup({
      mode: "plan",
      ask: async () => "allow",
      replies: [
        { toolCalls: [call("c1", "switch_mode", { mode: "build", reason: "The user said go ahead." })] },
        { text: "Now I can make the change." },
      ],
    });

    const result = await h.agent.runTurn("go ahead and implement it", new AbortController().signal);

    assert.equal(result.reason, "complete");
    assert.equal(h.asks.length, 1);
    assert.equal(h.agent.mode, "build");
    assert.equal(h.store.getSession(h.agent.sessionId)?.mode, "build");
    assert.deepEqual(
      h.events.find((event) => event.type === "mode_change"),
      { type: "mode_change", from: "plan", to: "build", by: "agent" },
    );
    const toolMessage = h.store.getMessages(h.agent.sessionId).find((message) => message.role === "tool");
    assert.match(toolMessage?.content ?? "", /Switched to BUILD mode/);
    const secondOffered = (h.provider.requests[1].tools ?? []).map((definition) => definition.function.name);
    assert.ok(secondOffered.includes("edit"));
    assert.ok(secondOffered.includes("bash"));
    assert.match(h.provider.requests[1].messages[0].content, /## Current mode: BUILD/);
  });
});

describe("Limits, aborts and state", () => {
  test("the step limit ends a long tool chain with a notice", async () => {
    const h = await setup({
      maxSteps: 2,
      replies: [
        { toolCalls: [call("c1", "read", { filePath: "app.ts" })] },
        { toolCalls: [call("c2", "read", { filePath: "app.ts" })] },
        { text: "This reply should never be requested." },
      ],
    });
    writeFileSync(path.join(h.root, "app.ts"), "const x = 1;\n");

    const result = await h.agent.runTurn("keep reading", new AbortController().signal);

    assert.equal(result.reason, "step_limit");
    assert.equal(result.steps, 2);
    assert.equal(h.provider.requests.length, 2);
    const notice = h.events.find((event) => event.type === "notice");
    assert.equal(notice?.type === "notice" ? notice.level : null, "warn");
    assert.match(notice?.type === "notice" ? notice.message : "", /Reached the step limit \(2 model calls\)/);
    const roles = h.store.getMessages(h.agent.sessionId).map((message) => message.role);
    assert.deepEqual(roles, ["user", "assistant", "tool", "assistant", "tool"]);
  });

  test("a turn that starts already aborted does nothing", async () => {
    const h = await setup({ replies: [{ text: "unused" }] });
    const controller = new AbortController();
    controller.abort();

    const result = await h.agent.runTurn("hi", controller.signal);

    assert.equal(result.reason, "aborted");
    assert.equal(result.steps, 0);
    assert.equal(h.provider.requests.length, 0);
    assert.deepEqual(eventTypes(h.events), ["turn_end"]);
    assert.deepEqual(
      h.store.getMessages(h.agent.sessionId).map((message) => message.role),
      ["user"],
    );
  });

  test("stopping while the model is streaming ends the turn as aborted", async () => {
    let started: () => void = () => {};
    const streamingStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const h = await setup({
      replies: [
        (request) => {
          started();
          return new Promise<Partial<ChatResult>>((_resolve, reject) => {
            request.signal?.addEventListener(
              "abort",
              () => reject(new GatewayError("aborted", "Request stopped.")),
              { once: true },
            );
          });
        },
      ],
    });
    const controller = new AbortController();
    const pending = h.agent.runTurn("write me a long story", controller.signal);
    await streamingStarted;
    controller.abort();
    const result = await pending;

    assert.equal(result.reason, "aborted");
    assert.equal(result.steps, 1);
    assert.equal(h.provider.requests.length, 1);
    assert.deepEqual(eventTypes(h.events), ["step_start", "text_end", "turn_end"]);
    assert.deepEqual(
      h.store.getMessages(h.agent.sessionId).map((message) => message.role),
      ["user"],
      "no assistant message should be stored for a reply that never finished",
    );
  });

  test("stopping during an approval skips remaining tool calls but keeps tool_calls answered", async () => {
    const controller = new AbortController();
    const h = await setup({
      ask: async () => {
        controller.abort();
        return "deny";
      },
      replies: [
        { toolCalls: [call("r1", "read", { filePath: "app.ts" })] },
        { text: "Read the file." },
        {
          text: "Making two edits.",
          toolCalls: [
            call("e1", "edit", { filePath: "app.ts", oldString: "const x = 1;", newString: "const x = 2;" }),
            call("e2", "edit", { filePath: "app.ts", oldString: "const x = 1;", newString: "const y = 9;" }),
          ],
        },
        { text: "This reply should never be requested." },
      ],
    });
    const appPath = path.join(h.root, "app.ts");
    writeFileSync(appPath, "const x = 1;\n");

    const warmUp = await h.agent.runTurn("read app.ts", new AbortController().signal);
    assert.equal(warmUp.reason, "complete");

    const result = await h.agent.runTurn("change app.ts twice", controller.signal);

    assert.equal(result.reason, "aborted");
    assert.equal(h.asks.length, 1);
    assert.equal(h.provider.requests.length, 3, "the model must not be called again after the abort");
    assert.equal(readFileSync(appPath, "utf8"), "const x = 1;\n");

    const messages = h.store.getMessages(h.agent.sessionId);
    assert.deepEqual(
      messages.map((message) => message.role),
      ["user", "assistant", "tool", "assistant", "user", "assistant", "tool", "tool"],
    );
    const assistantBatch = messages[5];
    assert.equal(assistantBatch.toolCalls?.length, 2);
    const firstReply = messages[6];
    const secondReply = messages[7];
    assert.equal(firstReply.toolCallId, "e1");
    assert.match(firstReply.content, /stopped the turn before this action ran/);
    assert.equal(secondReply.toolCallId, "e2");
    assert.equal(secondReply.content, TOOL_MESSAGE_PLACEHOLDER);

    // Transcript validity: every tool_call id from the assistant message has a reply.
    const repliedIds = messages.filter((message) => message.role === "tool").map((message) => message.toolCallId);
    const requestedIds = messages
      .filter((message) => message.role === "assistant")
      .flatMap((message) => (message.toolCalls ?? []).map((toolCall) => toolCall.id));
    for (const id of requestedIds) assert.ok(repliedIds.includes(id), `missing tool reply for ${id}`);

    const audit = h.store.db.prepare("SELECT status FROM tool_calls WHERE name = 'edit' ORDER BY id").all() as {
      status: string;
    }[];
    assert.deepEqual(
      audit.map((row) => row.status),
      ["denied", "blocked"],
    );
  });

  test("todowrite persists the list and shows it in the next system prompt", async () => {
    const h = await setup({
      replies: [
        {
          text: "Making a list.",
          toolCalls: [
            call("t1", "todowrite", {
              todos: [
                { content: "Write tests", status: "in_progress" },
                { content: "Run them", status: "pending" },
              ],
            }),
          ],
        },
        { text: "List saved." },
      ],
    });

    const result = await h.agent.runTurn("plan the work", new AbortController().signal);

    assert.equal(result.reason, "complete");
    assert.equal(h.asks.length, 0, "todowrite changes nothing on disk and needs no approval");
    assert.deepEqual(h.store.getSession(h.agent.sessionId)?.todos, [
      { content: "Write tests", status: "in_progress" },
      { content: "Run them", status: "pending" },
    ]);
    const secondSystem = h.provider.requests[1].messages[0].content;
    assert.match(secondSystem, /## Todo list/);
    assert.match(secondSystem, /- \[~\] Write tests/);
    assert.match(secondSystem, /- \[ \] Run them/);
    const toolMessage = h.store.getMessages(h.agent.sessionId).find((message) => message.role === "tool");
    assert.match(toolMessage?.content ?? "", /\[~\] Write tests/);
  });

  test("a warning is shown once when older messages do not fit in the context budget", async () => {
    const h = await setup({
      replies: [{ text: "New answer." }],
      config: { contextTokens: 500, maxToolResultChars: 2000 },
    });
    const sessionId = h.agent.sessionId;
    h.store.addMessage(sessionId, { role: "user", content: "old question ".repeat(250) });
    h.store.addMessage(sessionId, { role: "assistant", content: "old answer ".repeat(250) });

    const result = await h.agent.runTurn("new question", new AbortController().signal);

    assert.equal(result.reason, "complete");
    assert.equal(result.contextDropped, true);
    const notices = h.events.filter((event) => event.type === "notice");
    assert.equal(notices.length, 1);
    assert.equal(notices[0].type === "notice" ? notices[0].level : null, "warn");
    assert.match(notices[0].type === "notice" ? notices[0].message : "", /context budget/);
    assert.match(notices[0].type === "notice" ? notices[0].message : "", /\/compact/);
    const sent = h.provider.requests[0].messages;
    assert.equal(sent.length, 2);
    assert.equal(sent[0].role, "system");
    assert.deepEqual(sent[1], { role: "user", content: "new question" });
  });

  test("/compact stores a summary and later prompts send only the summary plus new messages", async () => {
    const summaryText = "Summary: the user said hello and the agent greeted them back.";
    const h = await setup({
      replies: [{ text: "First answer." }, { text: summaryText }, { text: "Second answer." }],
    });
    const controller = new AbortController();

    await h.agent.runTurn("hello", controller.signal);
    const before = h.store.getSession(h.agent.sessionId);
    assert.equal(before?.summary, null);

    const compacted = await h.agent.compact();
    assert.equal(compacted.ok, true, compacted.message);
    assert.equal(compacted.summarizedMessages, 2);
    assert.match(compacted.message, /Compacted 2 messages/);
    const session = h.store.getSession(h.agent.sessionId);
    assert.equal(session?.summary, summaryText);
    const storedBeforeCompact = h.store.getMessages(h.agent.sessionId);
    assert.equal(session?.summaryUpto, storedBeforeCompact[storedBeforeCompact.length - 1].id);
    assert.equal(storedBeforeCompact.length, 2, "compaction must never delete stored messages");

    // Compacting again with nothing new does not call the model.
    const again = await h.agent.compact();
    assert.equal(again.ok, false);
    assert.match(again.message, /Nothing new to compact since the last summary/);

    await h.agent.runTurn("what did I say?", controller.signal);

    const request = h.provider.requests[2];
    const system = request.messages[0].content;
    assert.match(system, /## Summary of earlier conversation/);
    assert.ok(system.includes(summaryText));
    assert.equal(request.messages.length, 2, "only the new user message should follow the system prompt");
    assert.deepEqual(request.messages[1], { role: "user", content: "what did I say?" });
    assert.equal(h.store.getMessageCount(h.agent.sessionId), 4);
  });
});

describe("describeToolCall", () => {
  test("builds short titles for each tool", () => {
    assert.equal(describeToolCall("read", '{"filePath":"src/app.ts"}'), "read src/app.ts");
    assert.equal(describeToolCall("edit", '{"filePath":"a.ts","oldString":"a","newString":"b"}'), "edit a.ts");
    assert.equal(describeToolCall("write", '{"filePath":"new.txt","content":"x"}'), "write new.txt");
    assert.equal(describeToolCall("glob", '{"pattern":"**/*.ts","path":"src"}'), "glob **/*.ts in src");
    assert.equal(describeToolCall("glob", '{"pattern":"*.md"}'), "glob *.md");
    assert.equal(describeToolCall("grep", '{"pattern":"foo","include":"*.ts"}'), "grep /foo/ in *.ts");
    assert.equal(describeToolCall("bash", '{"command":"npm test"}'), "bash npm test");
    assert.equal(
      describeToolCall("todowrite", '{"todos":[{"content":"a","status":"pending"},{"content":"b","status":"pending"}]}'),
      "update todo list (2 items)",
    );
    assert.equal(describeToolCall("switch_mode", '{"mode":"build"}'), "switch to build mode");
  });

  test("degrades gracefully on missing or broken arguments", () => {
    assert.equal(describeToolCall("read", "{broken"), "read");
    assert.equal(describeToolCall("bash", "{}"), "bash");
    assert.equal(describeToolCall("mystery", '{"x":1}'), "mystery");
    const long = describeToolCall("bash", JSON.stringify({ command: "x".repeat(300) }));
    assert.ok(long.startsWith("bash "));
    assert.ok(long.endsWith("…"));
    assert.ok(long.length < 110);
  });
});
