/* ==========================================================================
   EDIT TOOL  (src/tools/edit.ts)
   Changes part of an existing file by replacing an exact piece of text
   (`oldString`) with new text (`newString`). This is safer than rewriting a
   whole file because everything outside the replaced text stays untouched.

   Guards:
   - the file must be inside the project and not a secrets file
   - the model must have read the file first in this session
   - oldString must match exactly once, unless replaceAll is true
   - Windows CRLF vs Unix LF line endings are matched leniently, and new
     text is written back using the file's existing line endings
   - a snapshot of the old file is saved before writing so /undo works
   ========================================================================== */

import { writeFile } from "node:fs/promises";
import { z } from "zod";
import { readTextFile } from "./fsutil.ts";
import { unifiedDiff, diffStats } from "./diff.ts";
import { isSecretPath, PathError, resolveInJail } from "./paths.ts";
import { ToolError, type ToolContext, type ToolResult, type ToolSpec } from "./types.ts";
import { truncateMiddle } from "../util/text.ts";

export interface EditOutcome {
  ok: boolean;
  content?: string;
  replacements?: number;
  error?: string;
}

/**
 * Pure text-replacement logic (no disk access), exported for tests.
 * Returns the full new file content when the edit is valid.
 */
export function applyEdit(original: string, oldString: string, newString: string, replaceAll = false): EditOutcome {
  if (oldString.length === 0) {
    return { ok: false, error: "oldString must not be empty. Provide the exact text to replace." };
  }
  if (oldString === newString) {
    return { ok: false, error: "oldString and newString are identical, so the edit would change nothing." };
  }

  const fileUsesCrlf = original.includes("\r\n");
  const candidates: string[] = [oldString];
  const asLf = oldString.replace(/\r\n/g, "\n");
  const asCrlf = oldString.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
  if (asLf !== oldString) candidates.push(asLf);
  if (asCrlf !== oldString) candidates.push(asCrlf);

  let matched: string | null = null;
  for (const candidate of candidates) {
    if (candidate.length > 0 && original.includes(candidate)) {
      matched = candidate;
      break;
    }
  }
  if (matched === null) {
    return {
      ok: false,
      error:
        "oldString was not found in the file. Read the file again with the read tool and copy the exact text (including whitespace and punctuation).",
    };
  }

  let count = 0;
  let searchFrom = 0;
  while (true) {
    const found = original.indexOf(matched, searchFrom);
    if (found === -1) break;
    count++;
    searchFrom = found + matched.length;
  }

  if (count > 1 && !replaceAll) {
    return {
      ok: false,
      error: `oldString matches ${count} separate places. Add more surrounding lines so it is unique, or set replaceAll: true if every occurrence should change.`,
    };
  }

  // Line endings for the replacement text: follow the file's style.
  let replacement = newString;
  if (matched !== oldString) {
    // The model's oldString used different line endings than the file.
    replacement = fileUsesCrlf ? newString.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n") : newString.replace(/\r\n/g, "\n");
  } else if (fileUsesCrlf && !newString.includes("\r\n") && newString.includes("\n")) {
    replacement = newString.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
  }

  if (replaceAll) {
    return { ok: true, content: original.split(matched).join(replacement), replacements: count };
  }
  const index = original.indexOf(matched);
  const content = original.slice(0, index) + replacement + original.slice(index + matched.length);
  return { ok: true, content, replacements: 1 };
}

const schema = z.object({
  filePath: z.string().min(1).describe("Path of the file to change, relative to the project folder."),
  oldString: z
    .string()
    .min(1)
    .describe("The exact existing text to replace. Include enough surrounding lines to make it unique. Do not include line-number prefixes from the read tool."),
  newString: z.string().describe("The text that replaces oldString. Use an empty string to delete oldString."),
  replaceAll: z.boolean().optional().describe("Replace every occurrence of oldString (default false: exactly one must match)."),
});

interface EditPlan {
  abs: string;
  rel: string;
  original: string;
  updated: string;
  replacements: number;
}

async function planEdit(args: z.infer<typeof schema>, ctx: ToolContext): Promise<EditPlan> {
  const resolved = resolveInJail(ctx.cwd, args.filePath);
  const rel = resolved.rel || args.filePath;
  if (isSecretPath(rel)) {
    throw new ToolError(`Refusing to edit ${rel}: it looks like a secrets file (.env, keys, credentials).`);
  }
  if (!ctx.readFiles.has(resolved.abs)) {
    throw new ToolError(`You must read ${rel} with the read tool before editing it. Read it first, then try the edit again.`);
  }
  const { text } = await readTextFile(resolved.abs, rel);
  const outcome = applyEdit(text, args.oldString, args.newString, args.replaceAll ?? false);
  if (!outcome.ok) {
    throw new ToolError(`${rel}: ${outcome.error}`);
  }
  return { abs: resolved.abs, rel, original: text, updated: outcome.content!, replacements: outcome.replacements! };
}

export const editTool: ToolSpec<typeof schema> = {
  name: "edit",
  description:
    "Replace an exact piece of text in an existing file. Requires the file to have been read first with the read tool. oldString must match exactly once unless replaceAll is true. Prefer this over write for small changes, and make several focused edit calls instead of one giant rewrite.",
  schema,
  access: "write",
  planAllowed: false,

  async preview(args, ctx) {
    const plan = await planEdit(args, ctx);
    if (plan.original.length > 400_000 || plan.updated.length > 400_000) {
      return `${plan.rel}: large file, ${plan.replacements} replacement(s).`;
    }
    return truncateMiddle(unifiedDiff(plan.rel, plan.original, plan.updated), 6000);
  },

  async execute(args, ctx): Promise<ToolResult> {
    try {
      const plan = await planEdit(args, ctx);
      if (ctx.signal.aborted) return { ok: false, content: "Stopped by user." };

      await ctx.snapshotFile(plan.abs);
      await writeFile(plan.abs, plan.updated, "utf8");

      const stats = diffStats(plan.original, plan.updated);
      const summary = `edited ${plan.rel} (+${stats.added} -${stats.removed})`;
      const diff = plan.original.length > 60_000 ? "" : truncateMiddle(unifiedDiff(plan.rel, plan.original, plan.updated, 2), 4000);
      const content =
        `Edited ${plan.rel}: replaced ${plan.replacements} occurrence${plan.replacements === 1 ? "" : "s"} (+${stats.added} -${stats.removed} lines).` +
        (diff ? `\n\n${diff}` : "");
      return { ok: true, content, summary };
    } catch (error) {
      return { ok: false, content: messageOf(error) };
    }
  },
};

function messageOf(error: unknown): string {
  if (error instanceof ToolError || error instanceof PathError) return error.message;
  if (error instanceof Error) return `Edit failed: ${error.message}`;
  return String(error);
}
