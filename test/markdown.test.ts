/* ==========================================================================
   MARKDOWN RENDERER TESTS  (test/markdown.test.ts)
   The conversation view renders assistant text through markdown.js. These
   tests use a tiny fake DOM so the browser-only renderer can run in Node, and
   guard the inline loop against regressing into an endless recursion (which
   froze the whole page on any **bold** reply).
   ========================================================================== */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
// @ts-expect-error -- browser ES module without TypeScript declarations
import { renderMarkdown } from "../src/web/public/markdown.js";

interface FakeNode {
  tag: string;
  text: string;
  textContent: string;
  children: FakeNode[];
  append(...nodes: FakeNode[]): void;
  addEventListener(type: string, listener: () => void): void;
}

function fakeDocument() {
  const make = (tag: string, text = ""): FakeNode => {
    const node: FakeNode = {
      tag,
      text,
      children: [],
      get textContent() { return this.text; },
      set textContent(value: string) { this.text = String(value ?? ""); },
      append(...nodes: FakeNode[]) {
        for (const child of nodes) {
          if (child.tag === "#fragment") this.children.push(...child.children);
          else this.children.push(child);
        }
      },
      addEventListener() {},
    };
    return node;
  };
  return {
    createDocumentFragment: () => make("#fragment"),
    createTextNode: (text: string) => make("#text", String(text)),
    createElement: (tag: string) => make(tag),
  };
}

function dump(node: FakeNode): string {
  if (node.tag === "#fragment") return node.children.map(dump).join("");
  if (node.tag === "#text") return node.text;
  const attrs = node as unknown as Record<string, unknown>;
  const shown = [["class", attrs.class ?? attrs.className], ["href", attrs.href], ["target", attrs.target], ["rel", attrs.rel]]
    .filter(([, value]) => typeof value === "string")
    .map(([key, value]) => ` ${key}=${JSON.stringify(String(value))}`)
    .join("");
  const inner = node.children.map(dump).join("") || node.text;
  return `<${node.tag}${shown}>${inner}</${node.tag}>`;
}

function render(source: string): string {
  const globals = globalThis as unknown as { document?: unknown };
  const previous = globals.document;
  globals.document = fakeDocument();
  try {
    return dump(renderMarkdown(source) as unknown as FakeNode);
  } finally {
    if (previous === undefined) delete globals.document;
    else globals.document = previous;
  }
}

describe("markdown renderer", () => {
  test("renders bold, italic, code and several inline styles in one paragraph", () => {
    assert.equal(
      render("**Color scheme** and *italic* text with `code`"),
      "<p><strong>Color scheme</strong> and <em>italic</em> text with <code>code</code></p>",
    );
    assert.equal(
      render("**one** then **two** and _three_"),
      "<p><strong>one</strong> then <strong>two</strong> and <em>three</em></p>",
    );
  });

  test("keeps headings, lists, links and fenced code working", () => {
    assert.equal(
      render("## Heading\n\n- one\n- **two**\n\n[docs](https://example.com)\n\n```js\nlet a = 1;\n```"),
      "<h3>Heading</h3><ul><li>one</li><li><strong>two</strong></li></ul>" +
        '<p><a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a></p>' +
        '<div class="codeblock"><div class="codeblock-head"><span>js</span><button class="code-copy">Copy</button></div><pre><code>let a = 1;</code></pre></div>',
    );
  });
});
