/* ==========================================================================
   READ TOOL  (src/tools/read.ts)
   Lets the model look at a text file inside the project. Output has line
   numbers so the model can point at exact places when it later edits.

   Reading a file also "unlocks" it: edit and write refuse to touch a file
   the model has not read in this session.
   ========================================================================== */

import { z } from "zod";
import { readTextFile, splitLines } from "./fsutil.ts";
import { isSecretPath, PathError, resolveInJail } from "./paths.ts";
import type { ToolResult, ToolSpec } from "./types.ts";
import { truncateMiddle } from "../util/text.ts";

const DEFAULT_LINES = 400;
const MAX_LINES = 2000;
const MAX_OUTPUT_CHARS = 60_000;

const schema = z.object({
  filePath: z.string().min(1).describe("Path of the file to read, relative to the project folder."),
  offset: z.number().int().min(1).optional().describe("1-based line number to start from (default 1)."),
  limit: z.number().int().min(1).max(MAX_LINES).optional().describe(`How many lines to return (default ${DEFAULT_LINES}, max ${MAX_LINES}).`),
});

export const readTool: ToolSpec<typeof schema> = {
  name: "read",
  description:
    "Read a text file from the project. Returns numbered lines. Use offset and limit for big files and grep to find specific text first. You must read a file before editing or overwriting it.",
  schema,
  access: "read",
  planAllowed: true,

  async execute(args, ctx) {
    try {
      const resolved = resolveInJail(ctx.cwd, args.filePath);
      const label = resolved.rel || args.filePath;
      if (isSecretPath(resolved.rel)) {
        return fail(`Refusing to read ${label}: it looks like a secrets file (.env, keys, credentials). Ask the user for the specific value instead.`);
      }
      if (ctx.signal.aborted) return fail("Stopped by user.");

      const { text } = await readTextFile(resolved.abs, label);
      // Unlock the file for edit/write only after a successful read.
      ctx.readFiles.add(resolved.abs);

      const lines = splitLines(text);
      if (lines.length === 0) {
        return { ok: true, content: `${label}: file is empty.`, summary: "empty file" };
      }

      const offset = args.offset ?? 1;
      const limit = Math.min(args.limit ?? DEFAULT_LINES, MAX_LINES);
      if (offset > lines.length) {
        return fail(`${label} has only ${lines.length} lines, so offset ${offset} is past the end.`);
      }
      const start = offset;
      const end = Math.min(lines.length, offset + limit - 1);
      const width = Math.max(3, String(end).length);

      const header =
        start === 1 && end === lines.length
          ? `${label} · ${lines.length} line${lines.length === 1 ? "" : "s"}`
          : `${label} · ${lines.length} lines total · showing ${start}-${end}`;
      const body = lines
        .slice(start - 1, end)
        .map((line, index) => `${String(start + index).padStart(width)}| ${line}`)
        .join("\n");
      const more = end < lines.length ? `\n… more lines follow (${lines.length - end} not shown). Use offset=${end + 1} to continue or grep to search.` : "";

      const content = truncateMiddle(`${header}\n${body}${more}`, MAX_OUTPUT_CHARS);
      return {
        ok: true,
        content,
        summary: `${end - start + 1} of ${lines.length} lines`,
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
  if (error instanceof PathError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}
