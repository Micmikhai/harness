/* ==========================================================================
   TEXT HELPERS  (src/util/text.ts)
   Small, dependency-free string helpers used across the app:
   - trimming long text in the middle so the beginning and end survive
   - removing terminal control codes from text we did not author
   - formatting durations and numbers for the status line
   ========================================================================== */

// Matches ANSI escape sequences: colours, cursor moves, hyperlinks, etc.
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

// Control characters except tab (\t), newline (\n) and carriage return (\r).
// eslint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/**
 * Make untrusted text safe to print in a terminal (or store as plain text).
 * Removes ANSI escape codes and control characters. Keeps newlines and tabs.
 */
export function stripControl(text: string): string {
  return text.replace(ANSI_PATTERN, "").replace(CONTROL_PATTERN, "");
}

/**
 * Make untrusted text (model output, file contents, gateway headers) safe to
 * print in a terminal: removes escape codes and control characters and turns
 * carriage returns into normal newlines. Use this BEFORE adding our own
 * colour codes.
 */
export function terminalSafe(text: string): string {
  return stripControl(text).replace(/\r\n?/g, "\n");
}

/** Collapse whitespace to single spaces and cut to `max` characters. */
export function oneLine(text: string, max = 160): string {
  const flat = stripControl(text).replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, Math.max(0, max - 1)) + "…";
}

/**
 * Keep the start and the end of a long string, replacing the middle with a
 * short note. Useful for command output where both the beginning and the
 * final error lines matter.
 */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const note = `\n… [${text.length - maxChars} characters omitted] …\n`;
  const room = Math.max(200, maxChars - note.length);
  const head = Math.floor(room * 0.55);
  const tail = room - head;
  return text.slice(0, head) + note + text.slice(text.length - tail);
}

/** Human-friendly duration: 840ms, 4.2s, 1m 12s. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

/** 1234567 -> "1,234,567" */
export function formatNumber(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

/** 2048 -> "2.0 KB" */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
