/* ==========================================================================
   GREP TOOL  (src/tools/grep.ts)
   Searches file contents with a JavaScript regular expression and returns
   matching lines as "path:line: text".

   Runs in plain Node (no ripgrep dependency): it walks text files with the
   same safe walker as glob, skips binaries/large files/secrets, and stops
   after 150 matches so one search cannot flood the context.
   ========================================================================== */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { decodeTextBuffer } from "./fsutil.ts";
import { PathError, resolveInJail } from "./paths.ts";
import type { ToolResult, ToolSpec } from "./types.ts";
import { collectFiles, matchGlob } from "./walk.ts";
import { stripControl } from "../util/text.ts";

const MAX_MATCHES = 150;
const MAX_FILES = 4000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_LINE_CHARS = 240;

const schema = z.object({
  pattern: z.string().min(1).max(500).describe("JavaScript regular expression to search for, e.g. \"class \\\\w+Tool\"."),
  path: z.string().optional().describe("File or folder to search, relative to the project folder (default: whole project)."),
  include: z.string().optional().describe('Only search files whose path matches this glob, e.g. "*.ts" or "src/**/*.tsx".'),
  caseInsensitive: z.boolean().optional().describe("Ignore letter case (default false)."),
});

export const grepTool: ToolSpec<typeof schema> = {
  name: "grep",
  description:
    "Search file contents with a regular expression. Returns up to 150 matching lines as path:line: text. Skips node_modules, build output, binary and secrets files.",
  schema,
  access: "read",
  planAllowed: true,

  async execute(args, ctx) {
    try {
      let regex: RegExp;
      try {
        regex = new RegExp(args.pattern, args.caseInsensitive ? "i" : "");
      } catch (error) {
        return fail(`Invalid regular expression "${args.pattern}": ${(error as Error).message}`);
      }

      const base = resolveInJail(ctx.cwd, args.path ?? ".");
      const baseInfo = await stat(base.abs);
      let files: string[];
      if (baseInfo.isFile()) {
        files = [base.rel];
      } else {
        files = await collectFiles(ctx.cwd, { startRel: base.rel, maxFiles: MAX_FILES, signal: ctx.signal });
      }

      const matches: string[] = [];
      let matchedFiles = 0;
      let searchedFiles = 0;
      let skippedLarge = 0;
      let capped = false;

      for (const rel of files) {
        if (ctx.signal.aborted) return fail("Stopped by user.");
        if (args.include && !matchGlob(rel, args.include)) continue;
        const abs = path.join(ctx.cwd, ...rel.split("/"));

        let size: number;
        try {
          const info = await stat(abs);
          if (!info.isFile()) continue;
          size = info.size;
        } catch {
          continue;
        }
        if (size > MAX_FILE_BYTES) {
          skippedLarge++;
          continue;
        }

        let buffer: Buffer;
        try {
          buffer = await readFile(abs);
        } catch {
          continue;
        }
        const decoded = decodeTextBuffer(buffer);
        if (decoded.binary) continue;
        searchedFiles++;

        const lines = decoded.text.split(/\r?\n/);
        let fileMatched = false;
        for (let index = 0; index < lines.length; index++) {
          const line = lines[index];
          // Very long (usually minified) lines are cut before testing to keep
          // pathological regexes from running over megabyte strings.
          const subject = line.length > 4000 ? line.slice(0, 4000) : line;
          if (!regex.test(subject)) continue;
          const shown = stripControl(line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS - 1) + "…" : line).replace(/\t/g, "  ");
          matches.push(`${rel}:${index + 1}: ${shown}`);
          fileMatched = true;
          if (matches.length >= MAX_MATCHES) {
            capped = true;
            break;
          }
        }
        if (fileMatched) matchedFiles++;
        if (capped) break;
      }

      if (matches.length === 0) {
        const scope = base.rel ? ` under ${base.rel}` : "";
        const extra = skippedLarge > 0 ? ` (${skippedLarge} file${skippedLarge === 1 ? "" : "s"} larger than 512 KB skipped)` : "";
        return {
          ok: true,
          content: `No matches for /${args.pattern}/${args.include ? ` in files matching "${args.include}"` : ""}${scope}. Searched ${searchedFiles} files${extra}.`,
          summary: "0 matches",
        };
      }

      const notes: string[] = [];
      if (capped) notes.push(`stopped after ${MAX_MATCHES} matches; narrow the pattern, path or include filter to see more`);
      if (searchedFiles >= MAX_FILES) notes.push(`only the first ${MAX_FILES} files were examined`);
      const note = notes.length > 0 ? `\n… ${notes.join("; ")}.` : "";

      return {
        ok: true,
        content: `${matches.join("\n")}${note}`,
        summary: `${matches.length}${capped ? "+" : ""} matches in ${matchedFiles} file${matchedFiles === 1 ? "" : "s"}`,
      };
    } catch (error) {
      return fail(messageOf(error));
    }
  },
};

function fail(message: string): ToolResult {
  return { ok: false, content: message };
}

function messageOf(error: unknown): string {
  if (error instanceof PathError || error instanceof Error) return error.message;
  return String(error);
}
