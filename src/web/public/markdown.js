/* ==========================================================================
   MARKDOWN  (src/web/public/markdown.js)
   A tiny, safe Markdown renderer that builds DOM nodes only. Model output is
   untrusted text, so nothing here ever uses innerHTML.

   Supported: paragraphs, line breaks, fenced code, inline code, bold,
   italic, headings, bullet / numbered lists, blockquotes and links.
   ========================================================================== */

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\([^)\s]+\))/g;

function inline(text, parent) {
  let last = 0;
  // matchAll works on its own copy of the regex. A plain shared /g regex would
  // have its lastIndex reset by the recursive calls below for **bold** and
  // *italic*, making the outer loop restart from zero forever.
  for (const match of text.matchAll(INLINE)) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const token = match[0];
    if (token.startsWith("`")) {
      const code = document.createElement("code");
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      const strong = document.createElement("strong");
      inline(token.slice(2, -2), strong);
      parent.append(strong);
    } else if (token.startsWith("[")) {
      const cut = token.indexOf("](");
      const label = token.slice(1, cut);
      const href = token.slice(cut + 2, -1);
      if (/^(https?:|mailto:)/i.test(href)) {
        const a = document.createElement("a");
        a.href = href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = label;
        parent.append(a);
      } else {
        parent.append(document.createTextNode(token));
      }
    } else {
      const em = document.createElement("em");
      inline(token.slice(1, -1), em);
      parent.append(em);
    }
    last = match.index + token.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function codeBlock(code, lang) {
  const wrap = document.createElement("div");
  wrap.className = "codeblock";
  const head = document.createElement("div");
  head.className = "codeblock-head";
  const label = document.createElement("span");
  label.textContent = lang || "code";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "code-copy";
  copy.textContent = "Copy";
  copy.addEventListener("click", () => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).then(() => {
        copy.textContent = "Copied";
        setTimeout(() => { copy.textContent = "Copy"; }, 1400);
      }).catch(() => {});
    }
  });
  head.append(label, copy);
  const pre = document.createElement("pre");
  const el = document.createElement("code");
  el.textContent = code;
  pre.append(el);
  wrap.append(head, pre);
  return wrap;
}

/**
 * Render markdown into a DocumentFragment.
 * @param {string} text
 * @returns {DocumentFragment}
 */
export function renderMarkdown(text) {
  const frag = document.createDocumentFragment();
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  const lines = source.split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block.
    const fence = line.match(/^\s*```([\w+-]*)\s*$/);
    if (fence) {
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        code.push(lines[i]);
        i += 1;
      }
      i += 1;
      frag.append(codeBlock(code.join("\n"), fence[1]));
      continue;
    }

    if (!line.trim()) { i += 1; continue; }

    // Heading.
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = Math.min(4, heading[1].length);
      const h = document.createElement(`h${level + 1}`);
      inline(heading[2].replace(/\s+#+\s*$/, ""), h);
      frag.append(h);
      i += 1;
      continue;
    }

    // Bullet list.
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = document.createElement("ul");
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const li = document.createElement("li");
        inline(lines[i].replace(/^\s*[-*+]\s+/, ""), li);
        ul.append(li);
        i += 1;
      }
      frag.append(ul);
      continue;
    }

    // Numbered list.
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const ol = document.createElement("ol");
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        const li = document.createElement("li");
        inline(lines[i].replace(/^\s*\d+[.)]\s+/, ""), li);
        ol.append(li);
        i += 1;
      }
      frag.append(ol);
      continue;
    }

    // Blockquote.
    if (/^\s*>\s?/.test(line)) {
      const quote = document.createElement("blockquote");
      const inner = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        inner.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const p = document.createElement("p");
      inline(inner.join(" "), p);
      quote.append(p);
      frag.append(quote);
      continue;
    }

    // Paragraph: collect until blank line or another block start.
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    const p = document.createElement("p");
    para.forEach((part, index) => {
      if (index > 0) p.append(document.createElement("br"));
      inline(part, p);
    });
    frag.append(p);
  }
  return frag;
}
