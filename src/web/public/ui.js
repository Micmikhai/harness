/* ==========================================================================
   UI HELPERS  (src/web/public/ui.js)
   Tiny DOM builder, formatting helpers and the toast queue.
   ========================================================================== */

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = String(value);
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key === "value") node.value = String(value);
    else if (key === "style") Object.assign(node.style, value);
    else if (["checked", "disabled", "hidden", "open", "selected"].includes(key)) node[key] = Boolean(value);
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else node.setAttribute(key, String(value));
  }
  append(node, children);
  return node;
}

export function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === "") continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function formatNumber(value) {
  return Math.round(Number(value) || 0).toLocaleString("en-US");
}

export function compactNumber(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatDuration(ms) {
  const n = Number(ms) || 0;
  if (n < 1000) return `${Math.round(n)}ms`;
  const seconds = n / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}

export function relativeTime(ms) {
  const diff = Date.now() - ms;
  if (!Number.isFinite(diff) || diff < 45_000) return "just now";
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)}h ago`;
  if (diff < 7 * 86_400_000) return `${Math.round(diff / 86_400_000)}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function fullTime(ms) {
  try {
    return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function hostLabel(baseUrl) {
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.host}${path}`;
  } catch {
    return String(baseUrl || "");
  }
}

export function toolIcon(name) {
  switch (name) {
    case "read": return "eye";
    case "glob":
    case "grep": return "search";
    case "edit":
    case "write": return "pencil";
    case "bash": return "terminal";
    case "todowrite": return "list";
    case "switch_mode": return "switch";
    default: return "dot";
  }
}

export function toolStatusLabel(status) {
  switch (status) {
    case "running": return "Running";
    case "awaiting": return "Needs you";
    case "allowed": return "Approved";
    case "ok": return "Done";
    case "error": return "Failed";
    case "denied": return "Denied";
    case "blocked": return "Blocked";
    default: return "Queued";
  }
}

export function prettyJson(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return String(text ?? "");
  }
}

export function toast(message, kind = "info") {
  const host = document.getElementById("toasts");
  if (!host) return;
  const item = el("div", { class: `toast ${kind}` }, el("span", { class: "toast-dot", "aria-hidden": "true" }), el("span", { text: message }));
  host.append(item);
  setTimeout(() => item.classList.add("out"), 3600);
  setTimeout(() => item.remove(), 4100);
}

export function hostOf(baseUrl) {
  try { return new URL(baseUrl).host; } catch { return hostLabel(baseUrl); }
}
