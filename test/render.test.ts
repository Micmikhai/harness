/* ==========================================================================
   UI RENDERER AND APPROVAL TESTS  (test/render.test.ts)
   The terminal UI must:
   - print events in a readable order (and hide reasoning when asked)
   - strip terminal escape codes from model output, file contents and
     previews so untrusted text cannot control the terminal
   - treat Ctrl+C / EOF / anything that is not yes as "deny"
   ========================================================================== */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TurnResult } from "../src/agent/events.ts";
import { colouriseDiff, createApprovalAsker } from "../src/ui/approval.ts";
import { setColourEnabled } from "../src/ui/ansi.ts";
import type { LineReader } from "../src/ui/input.ts";
import { Renderer } from "../src/ui/render.ts";
import type { ApprovalRequest } from "../src/tools/types.ts";

function baseResult(overrides: Partial<TurnResult> = {}): TurnResult {
  return {
    reason: "complete",
    steps: 2,
    durationMs: 1234,
    usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
    routedVia: "provider/model-x",
    model: "model-x",
    contextDropped: false,
    ...overrides,
  };
}

function fakeReader(answer: string | null, prompts?: string[]): LineReader {
  return {
    ask: async (prompt: string) => {
      prompts?.push(prompt);
      return answer;
    },
  } as unknown as LineReader;
}

describe("Renderer", () => {
  test("prints a full turn in a readable, colour-free layout", () => {
    setColourEnabled(false);
    const out: string[] = [];
    const renderer = new Renderer({ write: (text) => out.push(text) });

    renderer.onEvent({ type: "step_start", step: 1 });
    renderer.onEvent({ type: "reasoning_delta", text: "thinking about it" });
    renderer.onEvent({ type: "text_delta", text: "Here is the answer." });
    renderer.onEvent({ type: "text_end" });
    const call = { id: "c1", name: "read", arguments: '{"filePath":"src/app.ts"}' };
    renderer.onEvent({ type: "tool_start", call, title: "read src/app.ts" });
    renderer.onEvent({ type: "tool_end", call, name: "read", ok: true, summary: "2 of 2 lines", content: "x" });
    renderer.onEvent({ type: "tool_end", call, name: "read", ok: false, summary: "failed badly", content: "x" });
    renderer.onEvent({ type: "mode_change", from: "build", to: "plan", by: "agent" });
    renderer.onEvent({ type: "notice", level: "warn", message: "careful now" });
    renderer.onEvent({ type: "notice", level: "error", message: "it broke" });
    renderer.onEvent({ type: "notice", level: "info", message: "just so you know" });
    renderer.onEvent({ type: "turn_end", result: baseResult() });

    const text = out.join("");
    assert.ok(text.includes("✻ thinking about it"));
    assert.ok(text.includes("Here is the answer."));
    assert.ok(text.includes("● read src/app.ts"));
    assert.ok(text.includes("  ✓ 2 of 2 lines"));
    assert.ok(text.includes("  ✗ failed badly"));
    assert.ok(text.includes("◆ Switched to PLAN mode"));
    assert.ok(text.includes("! careful now"));
    assert.ok(text.includes("✗ it broke"));
    assert.ok(text.includes("i just so you know"));
    assert.ok(text.includes("── 1.2s · 2 steps · 1,500 tokens · via provider/model-x"));
    assert.equal(text.includes("\u001b"), false, "no colour codes when colour is disabled");
  });

  test("hides reasoning when showReasoning is off", () => {
    setColourEnabled(false);
    const out: string[] = [];
    const renderer = new Renderer({ write: (text) => out.push(text), showReasoning: false });
    renderer.onEvent({ type: "reasoning_delta", text: "secret thoughts" });
    renderer.onEvent({ type: "text_delta", text: "visible answer" });
    renderer.onEvent({ type: "text_end" });
    const text = out.join("");
    assert.equal(text.includes("secret thoughts"), false);
    assert.ok(text.includes("visible answer"));
  });

  test("renders the aborted footer instead of token stats", () => {
    setColourEnabled(false);
    const out: string[] = [];
    const renderer = new Renderer({ write: (text) => out.push(text) });
    renderer.onEvent({ type: "turn_end", result: baseResult({ reason: "aborted", durationMs: 400 }) });
    const text = out.join("");
    assert.ok(text.includes("── stopped after 400ms"));
    assert.equal(text.includes("tokens"), false);
  });

  test("strips escape sequences injected through model output, titles and summaries", () => {
    setColourEnabled(false);
    const out: string[] = [];
    const renderer = new Renderer({ write: (text) => out.push(text) });
    const evil = "\u001b[31mred\u001b[0m\u001b]52;c;cHdu=\u0007\u001b[2J";
    renderer.onEvent({ type: "reasoning_delta", text: evil });
    renderer.onEvent({ type: "text_delta", text: `answer ${evil}` });
    renderer.onEvent({ type: "text_end" });
    renderer.onEvent({
      type: "tool_start",
      call: { id: "c1", name: "bash", arguments: "{}" },
      title: `bash ${evil}`,
    });
    renderer.onEvent({
      type: "tool_end",
      call: { id: "c1", name: "bash", arguments: "{}" },
      name: "bash",
      ok: false,
      summary: evil,
      content: evil,
    });
    renderer.onEvent({ type: "notice", level: "warn", message: evil });
    renderer.onEvent({ type: "turn_end", result: baseResult({ routedVia: evil }) });

    const text = out.join("");
    assert.equal(text.includes("\u001b"), false, "ESC must never reach the terminal");
    assert.equal(text.includes("\u0007"), false, "BEL must never reach the terminal");
    assert.ok(text.includes("answer red"));
    assert.ok(text.includes("bash red"));
  });

  test("ensureNewLine closes an unfinished streamed line once", () => {
    const out: string[] = [];
    const renderer = new Renderer({ write: (text) => out.push(text) });
    renderer.onEvent({ type: "text_delta", text: "no newline yet" });
    renderer.ensureNewLine();
    renderer.ensureNewLine();
    assert.equal(out.join(""), "no newline yet\n");
  });
});

describe("approval previews", () => {
  test("colouriseDiff colours diff lines and strips control codes", () => {
    setColourEnabled(false);
    const plain = colouriseDiff("--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new\n context\u001b[2J");
    assert.ok(plain.includes("-old"));
    assert.ok(plain.includes("+new"));
    assert.equal(plain.includes("\u001b"), false);

    setColourEnabled(true);
    try {
      const coloured = colouriseDiff("+added\n-removed");
      assert.ok(coloured.includes("\u001b["));
      assert.ok(coloured.includes("added"));
    } finally {
      setColourEnabled(false);
    }
  });

  test("asks a tool question and maps answers safely", async () => {
    const cases: [string | null, string][] = [
      ["y", "allow"],
      ["Y", "allow"],
      ["yes", "allow"],
      ["a", "always"],
      ["always", "always"],
      ["n", "deny"],
      ["", "deny"],
      ["maybe", "deny"],
      [null, "deny"],
    ];
    const request: ApprovalRequest = {
      kind: "tool",
      toolName: "edit",
      title: "edit app.ts",
      preview: "@@ -1 +1 @@\n-const x = 1;\n+const x = 2;",
      question: "Allow edit?",
    };
    setColourEnabled(false);
    for (const [answer, expected] of cases) {
      const out: string[] = [];
      const prompts: string[] = [];
      const asker = createApprovalAsker({ reader: fakeReader(answer, prompts), write: (text) => out.push(text) });
      const decision = await asker(request);
      assert.equal(decision, expected, `answer ${JSON.stringify(answer)} should map to ${expected}`);
      const printed = out.join("");
      assert.ok(printed.includes("-const x = 1;"));
      assert.ok(printed.includes("+const x = 2;"));
      assert.equal(prompts.length, 1);
      assert.match(prompts[0], /Allow\?/);
      assert.match(prompts[0], /always/);
    }
  });

  test("asks a mode-switch question with yes/no and defaults to deny", async () => {
    setColourEnabled(false);
    const request: ApprovalRequest = {
      kind: "mode",
      title: "Switch from Plan to Build mode",
      preview: "Reason: The user said go ahead.",
      question: "Switch to Build mode? You will then be asked to approve each change.",
    };

    const yesOut: string[] = [];
    const yesPrompts: string[] = [];
    const yes = await createApprovalAsker({
      reader: fakeReader("y", yesPrompts),
      write: (text) => yesOut.push(text),
    })(request);
    assert.equal(yes, "allow");
    assert.ok(yesOut.join("").includes("Switch from Plan to Build mode"));
    assert.ok(yesOut.join("").includes("Reason: The user said go ahead."));
    assert.equal(yesPrompts.length, 1);
    assert.match(yesPrompts[0], /Switch to Build mode\?/);
    assert.ok(yesPrompts[0].includes("[y/N]"));

    const no = await createApprovalAsker({ reader: fakeReader(""), write: () => {} })(request);
    assert.equal(no, "deny");
    const cancelled = await createApprovalAsker({ reader: fakeReader(null), write: () => {} })(request);
    assert.equal(cancelled, "deny");
  });

  test("previews never let file contents inject terminal escape codes", async () => {
    const out: string[] = [];
    const evil = "\u001b]52;c;cHdu=\u0007\u001b[31mEVIL\u001b[0m";
    const asker = createApprovalAsker({ reader: fakeReader("n"), write: (text) => out.push(text) });
    await asker({
      kind: "tool",
      toolName: "edit",
      title: `edit ${evil}`,
      preview: `--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-${evil}\n+safe`,
      question: "Allow edit?",
    });
    const printed = out.join("");
    assert.equal(printed.includes("\u001b"), false);
    assert.equal(printed.includes("\u0007"), false);
    assert.ok(printed.includes("EVIL"));
    assert.ok(printed.includes("+safe"));
  });

  test("bash previews show the command on its own line", async () => {
    const out: string[] = [];
    const asker = createApprovalAsker({ reader: fakeReader("n"), write: (text) => out.push(text) });
    await asker({
      kind: "tool",
      toolName: "bash",
      title: "bash npm test",
      preview: "$ npm test\n(Windows PowerShell)",
      question: "Allow bash?",
    });
    const printed = out.join("");
    assert.ok(printed.includes("  $ npm test"));
    assert.ok(printed.includes("(Windows PowerShell)"));
  });
});
