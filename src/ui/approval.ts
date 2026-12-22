/* ==========================================================================
   APPROVAL PROMPTS  (src/ui/approval.ts)
   The terminal side of the permission gate. When the agent loop needs a
   yes/no answer it calls the function created here, which:

   - shows the diff (edit/write), the command (bash) or the reason (mode
     switch) that was prepared by the tool's preview()
   - asks a short question with a default-safe answer (No)
   - returns "allow", "always" (allow this tool for the rest of the run) or
     "deny"

   Ctrl+C or Ctrl+D while a question is open counts as "deny", never as
   "allow". File contents shown in previews are sanitised so they cannot
   inject terminal escape codes.
   ========================================================================== */

import type { ApprovalAsker, ApprovalDecision, ApprovalRequest } from "../tools/types.ts";
import { stripControl, terminalSafe } from "../util/text.ts";
import { bold, cyan, dim, green, red, yellow } from "./ansi.ts";
import type { LineReader } from "./input.ts";

export interface ApprovalUiOptions {
  reader: LineReader;
  write?: (text: string) => void;
}

/** Colour a unified diff: + green, - red, @@ cyan, headers bold, rest dim. */
export function colouriseDiff(preview: string): string {
  return preview
    .split(/\r?\n/)
    .map((raw) => {
      const line = stripControl(raw).replace(/\t/g, "  ");
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("Index:") || line.startsWith("===")) return bold(line);
      if (line.startsWith("@@")) return cyan(line);
      if (line.startsWith("+")) return green(line);
      if (line.startsWith("-")) return red(line);
      return dim(line);
    })
    .join("\n");
}

function renderPreview(request: ApprovalRequest): string {
  const preview = request.preview ?? "";
  if (preview.length === 0) return "";
  if (request.kind === "mode") {
    return preview.split(/\r?\n/).map((line) => `  ${dim(terminalSafe(line))}`).join("\n");
  }
  if (request.toolName === "bash") {
    // First line is "$ command", optional second line is the shell / folder note.
    const lines = preview.split(/\r?\n/).map((line) => terminalSafe(line));
    return lines.map((line, index) => (index === 0 ? `  ${bold(yellow(line))}` : `  ${dim(line)}`)).join("\n");
  }
  return preview
    .split(/\r?\n/)
    .map((line) => `  ${colouriseDiffLine(line)}`)
    .join("\n");
}

function colouriseDiffLine(raw: string): string {
  const line = stripControl(raw).replace(/\t/g, "  ");
  if (line.startsWith("+++") || line.startsWith("---")) return bold(line);
  if (line.startsWith("@@")) return cyan(line);
  if (line.startsWith("+")) return green(line);
  if (line.startsWith("-")) return red(line);
  if (line.startsWith("New file")) return bold(line);
  return dim(line);
}

/**
 * Create the asker function used by the agent loop.
 * Prints the request, reads one line, and maps the answer safely.
 */
export function createApprovalAsker(options: ApprovalUiOptions): ApprovalAsker {
  const write = options.write ?? ((text: string) => process.stdout.write(text));

  return async (request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision> => {
    if (request.kind === "mode") {
      write("\n");
      write(`${cyan("◆")} ${bold(terminalSafe(request.title))}\n`);
      const preview = renderPreview(request);
      if (preview.length > 0) write(`${preview}\n`);
      const answer = await options.reader.ask(`${bold(terminalSafe(request.question))} ${dim("[y/N]")} `, {
        onInterrupt: () => "cancel",
        signal,
      });
      const text = (answer ?? "").trim().toLowerCase();
      return text === "y" || text === "yes" ? "allow" : "deny";
    }

    const preview = renderPreview(request);
    if (preview.length > 0) write(`${preview}\n`);
    const answer = await options.reader.ask(
      `${bold("Allow?")} ${dim("y = yes · n = no · a = always for this session")} ${dim("›")} `,
      { onInterrupt: () => "cancel", signal },
    );
    if (answer === null) return "deny";
    const text = answer.trim().toLowerCase();
    if (text === "y" || text === "yes") return "allow";
    if (text === "a" || text === "always") return "always";
    return "deny";
  };
}
