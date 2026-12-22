/* ==========================================================================
   GLOB TOOL  (src/tools/glob.ts)
   Finds files by name pattern, such as every .ts file under src/, or *.json.
   Results are sorted with the most recently modified files first and capped
   at 200 so a single tool call cannot flood the model's context.
   ========================================================================== */

import { stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { matchGlob, collectFiles } from "./walk.ts";
import { PathError, resolveInJail } from "./paths.ts";
import type { ToolResult, ToolSpec } from "./types.ts";

const MAX_RESULTS = 200;

const schema = z.object({
  pattern: z.string().min(1).describe('Glob pattern, e.g. "src/**/*.ts", "*.json", "**/*test*".'),
  path: z.string().optional().describe("Folder to search in, relative to the project folder (default: project root)."),
});

export const globTool: ToolSpec<typeof schema> = {
  name: "glob",
  description:
    "Find files by path pattern. Skips node_modules, .git, build output, lockfiles, binaries and secrets files. Does not look inside file contents (use grep for that).",
  schema,
  access: "read",
  planAllowed: true,

  async execute(args, ctx) {
    try {
      const base = resolveInJail(ctx.cwd, args.path ?? ".");
      const baseInfo = await stat(base.abs);
      const scopeLabel = base.rel ? `${base.rel}/` : "";

      let candidates: string[];
      if (baseInfo.isFile()) {
        candidates = matchGlob(base.rel, args.pattern) ? [base.rel] : [];
      } else {
        const files = await collectFiles(ctx.cwd, {
          startRel: base.rel,
          maxFiles: 5000,
          signal: ctx.signal,
        });
        candidates = files.filter((rel) => matchGlob(rel, args.pattern));
      }

      if (candidates.length === 0) {
        return {
          ok: true,
          content: `No files matched "${args.pattern}"${base.rel ? ` under ${base.rel}` : ""}. Try a broader pattern such as "**/*" or check the folder name.`,
          summary: "0 files",
        };
      }

      // Most recently modified first, like a "recent files" list.
      const timed = await Promise.all(
        candidates.slice(0, 1000).map(async (rel) => {
          try {
            const info = await stat(path.join(ctx.cwd, ...rel.split("/")));
            return { rel, mtime: info.mtimeMs };
          } catch {
            return { rel, mtime: 0 };
          }
        }),
      );
      timed.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
      const shown = timed.slice(0, MAX_RESULTS).map((item) => item.rel);
      const truncated = candidates.length > MAX_RESULTS;
      const note = truncated ? `\n… showing ${MAX_RESULTS} of ${candidates.length} matches. Narrow the pattern or path to see the rest.` : "";

      return {
        ok: true,
        content: `${shown.join("\n")}${note}`,
        summary: `${shown.length}${truncated ? ` of ${candidates.length}` : ""} files${base.rel ? ` in ${scopeLabel}` : ""}`,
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
