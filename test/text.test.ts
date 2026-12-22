/* ==========================================================================
   TEXT HELPER TESTS  (test/text.test.ts)
   stripControl/terminalSafe must remove ANSI and control codes while keeping
   newlines and tabs; the formatters feed the status lines.
   ========================================================================== */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  formatBytes,
  formatDuration,
  formatNumber,
  oneLine,
  stripControl,
  terminalSafe,
  truncateMiddle,
} from "../src/util/text.ts";

describe("stripControl and terminalSafe", () => {
  test("removes CSI colours, cursor moves and OSC sequences", () => {
    assert.equal(stripControl("\u001b[31mred\u001b[0m"), "red");
    assert.equal(stripControl("a\u001b[2Jb"), "ab");
    assert.equal(stripControl("x\u001b]0;window title\u0007y"), "xy");
    assert.equal(stripControl("x\u001b]8;;https://example.com\u001b\\link\u001b]8;;\u001b\\"), "xlink");
    assert.equal(stripControl("bell\u0007 and \u0008backspace"), "bell and backspace");
  });

  test("keeps tabs and newlines", () => {
    assert.equal(stripControl("a\tb\nc"), "a\tb\nc");
  });

  test("terminalSafe also normalises CRLF to plain newlines", () => {
    assert.equal(terminalSafe("a\r\nb\rc"), "a\nb\nc");
    assert.equal(terminalSafe("\u001b[32mok\u001b[0m\r\n"), "ok\n");
  });
});

describe("oneLine", () => {
  test("flattens whitespace and truncates with an ellipsis", () => {
    assert.equal(oneLine("  hello\n\tworld  "), "hello world");
    assert.equal(oneLine("a\u001b[31mb"), "ab");
    const long = oneLine("word ".repeat(30), 20);
    assert.equal(long.length, 20);
    assert.ok(long.endsWith("…"));
    assert.equal(oneLine("short", 10), "short");
  });
});

describe("truncateMiddle", () => {
  test("returns short text unchanged", () => {
    assert.equal(truncateMiddle("hello", 100), "hello");
    assert.equal(truncateMiddle("exact", 5), "exact");
  });

  test("keeps both ends and says how much was removed", () => {
    const input = "START-" + "x".repeat(5000) + "-END";
    const output = truncateMiddle(input, 400);
    assert.ok(output.length < 500, `expected a shortened string, got ${output.length} chars`);
    assert.ok(output.startsWith("START-"));
    assert.ok(output.endsWith("-END"));
    assert.match(output, /characters omitted/);
  });

  test("never returns something much larger than the limit even for tiny limits", () => {
    const output = truncateMiddle("y".repeat(3000), 10);
    assert.ok(output.length < 350, `got ${output.length} chars`);
    assert.match(output, /characters omitted/);
  });
});

describe("formatters", () => {
  test("formatDuration", () => {
    assert.equal(formatDuration(0), "0ms");
    assert.equal(formatDuration(840), "840ms");
    assert.equal(formatDuration(4200), "4.2s");
    assert.equal(formatDuration(72_000), "1m 12s");
  });

  test("formatNumber", () => {
    assert.equal(formatNumber(1234567), "1,234,567");
    assert.equal(formatNumber(0), "0");
  });

  test("formatBytes", () => {
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(2048), "2.0 KB");
    assert.equal(formatBytes(3 * 1024 * 1024), "3.0 MB");
  });
});
