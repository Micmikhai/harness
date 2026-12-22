/* ==========================================================================
   DIFF HELPERS  (src/tools/diff.ts)
   Wraps the "diff" package so edit/write can show the user what will change
   before they approve it, and report +/- line counts afterwards.
   ========================================================================== */

import { createTwoFilesPatch, diffLines } from "diff";

/** Unified diff with 3 lines of context around each change. */
export function unifiedDiff(rel: string, before: string, after: string, context = 3): string {
  return createTwoFilesPatch(rel, rel, before, after, "", "", { context });
}

/** Count added and removed lines between two versions of a file. */
export function diffStats(before: string, after: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const part of diffLines(before, after)) {
    if (!part.added && !part.removed) continue;
    const lines = part.count ?? part.value.split("\n").filter((line, index, all) => !(index === all.length - 1 && line === "")).length;
    if (part.added) added += lines;
    if (part.removed) removed += lines;
  }
  return { added, removed };
}
