/* ==========================================================================
   WRITE TOOL  (src/tools/write.ts)
   Creates a new file, or fully replaces the contents of an existing one.

   Guards:
   - inside the project folder, not a secrets file
   - to overwrite an existing file the model must have read it first
   - parent folders are created automatically for new files
   - a snapshot is saved before writing so /undo can restore the old file
     (or delete a newly created file)
   ========================================================================== */

import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { diffStats, unifiedDiff } from "./diff.ts";
import { readTextFile, splitLines } from "./fsutil.ts";
import { isSecretPath, PathError, resolveInJail } from "./paths.ts";
import { ToolError, type ToolContext, type ToolResult, type ToolSpec } from "./types.ts";
import { truncateMiddle } from "../util/text.ts";

const schema = z.object({
  filePath: z.string().min(1).describe("Path of the file to write, relative to the project folder."),
  content: z.string().describe("The complete new content of the file."),
});

interface WritePlan {
  abs: string;
  rel: string;
  existed: boolean;
  oldContent: string | null;
}

async function planWrite(args: z.infer<typeof schema>, ctx: ToolContext): Promise<WritePlan> {
  const resolved = resolveInJail(ctx.cwd, args.filePath);
  const rel = resolved.rel || args.filePath;
  if (isSecretPath(rel)) {
    throw new ToolError(`Refusing to write ${rel}: it looks like a secrets file (.env, keys, credentials).`);
  }

  let existed = false;
  try {
    const info = await stat(resolved.abs);
    existed = true;
    if (info.isDirectory()) {
      throw new ToolError(`${rel} is a directory, not a file. Choose a file path inside it.`);
    }
    if (!info.isFile()) {
      throw new ToolError(`${rel} is not a regular file.`);
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ToolError(`Could not access ${rel}: ${(error as Error).message}`);
    }
  }

  if (!existed) {
    return { abs: resolved.abs, rel, existed: false, oldContent: null };
  }
  if (!ctx.readFiles.has(resolved.abs)) {
    throw new ToolError(
      `File already exists: ${rel}. Read it with the read tool before overwriting it, or use the edit tool for a small change.`,
    );
  }
  const { text } = await readTextFile(resolved.abs, rel);
  return { abs: resolved.abs, rel, existed: true, oldContent: text };
}

export const writeTool: ToolSpec<typeof schema> = {
  name: "write",
  description:
    "Create a new file, or replace an existing file's whole content. Use for new files or complete rewrites; for small changes to existing files use edit instead. Overwriting an existing file requires reading it first. Parent folders are created automatically.",
  schema,
  access: "write",
  planAllowed: false,

  async preview(args, ctx) {
    const plan = await planWrite(args, ctx);
    if (plan.oldContent !== null) {
      if (plan.oldContent.length > 400_000 || args.content.length > 400_000) {
        return `${plan.rel}: large file will be replaced completely.`;
      }
      return truncateMiddle(unifiedDiff(plan.rel, plan.oldContent, args.content), 6000);
    }
    const lines = splitLines(args.content);
    const shown = lines.slice(0, 60).map((line) => `+${line}`).join("\n");
    const more = lines.length > 60 ? `\n… (${lines.length - 60} more lines)` : "";
    return truncateMiddle(`New file ${plan.rel} (${lines.length} lines):\n${shown}${more}`, 6000);
  },

  async execute(args, ctx): Promise<ToolResult> {
    try {
      const plan = await planWrite(args, ctx);
      if (ctx.signal.aborted) return { ok: false, content: "Stopped by user." };

      await ctx.snapshotFile(plan.abs);
      await mkdir(path.dirname(plan.abs), { recursive: true });
      await writeFile(plan.abs, args.content, "utf8");

      const lines = splitLines(args.content).length;
      const bytes = Buffer.byteLength(args.content, "utf8");
      if (!plan.existed || plan.oldContent === null) {
        return {
          ok: true,
          content: `Created ${plan.rel} (${lines} line${lines === 1 ? "" : "s"}, ${bytes} bytes).`,
          summary: `created ${plan.rel} (${lines} lines)`,
        };
      }
      let stats = { added: lines, removed: 0 };
      try {
        stats = diffStats(plan.oldContent, args.content);
      } catch {
        // stats are only for the summary line
      }
      return {
        ok: true,
        content: `Overwrote ${plan.rel} (${lines} line${lines === 1 ? "" : "s"}, ${bytes} bytes; +${stats.added} -${stats.removed} lines).`,
        summary: `wrote ${plan.rel} (+${stats.added} -${stats.removed})`,
      };
    } catch (error) {
      return { ok: false, content: messageOf(error) };
    }
  },
};

function messageOf(error: unknown): string {
  if (error instanceof ToolError || error instanceof PathError) return error.message;
  if (error instanceof Error) return `Write failed: ${error.message}`;
  return String(error);
}
