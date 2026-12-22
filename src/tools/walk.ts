/* ==========================================================================
   FILE WALKER AND GLOB MATCHING  (src/tools/walk.ts)
   Shared by the glob and grep tools.

   collectFiles() walks a folder and returns relative file paths, skipping:
   - heavy/generated folders (node_modules, .git, dist, build, ...)
   - secrets files (.env, keys, ...) and junk (images, lockfiles, binaries)
   - symlinks (so a link inside the project cannot point us outside it)

   matchGlob() checks a relative path against a minimatch-style pattern
   (for example src, a double-star folder wildcard, then a star-dot-ts file
   pattern) using Node's built-in path.posix.matchesGlob.
   ========================================================================== */

import { readdir } from "node:fs/promises";
import path from "node:path";
import { IGNORED_DIRECTORIES, isIgnoredFile, isSecretPath } from "./paths.ts";

export interface CollectOptions {
  /** Folder relative to root to start from ("" for the root itself). */
  startRel?: string;
  /** Maximum number of files to collect before stopping. */
  maxFiles?: number;
  /** Maximum folder depth to descend. */
  maxDepth?: number;
  signal?: AbortSignal;
}

/**
 * Collect file paths relative to `root`, using forward slashes.
 * Results are in a stable order (folders and files sorted by name).
 */
export async function collectFiles(root: string, options: CollectOptions = {}): Promise<string[]> {
  const { startRel = "", maxFiles = 5000, maxDepth = 20, signal } = options;
  const results: string[] = [];
  const startAbs = startRel ? path.join(root, ...startRel.split("/")) : root;

  async function walk(absDir: string, relDir: string, depth: number): Promise<void> {
    if (results.length >= maxFiles || depth > maxDepth) return;
    if (signal?.aborted) return;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return; // unreadable folder: skip quietly
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles || signal?.aborted) return;
      // Symlinks are skipped entirely: they can escape the project or loop.
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        await walk(path.join(absDir, entry.name), rel, depth + 1);
      } else if (entry.isFile()) {
        if (isSecretPath(rel) || isIgnoredFile(rel)) continue;
        results.push(rel);
      }
    }
  }

  await walk(startAbs, startRel.split("/").filter(Boolean).join("/"), 0);
  return results;
}

/**
 * Check whether a relative path matches a glob pattern.
 * - "src/**\/*.ts"  recursive
 * - "src/*.ts"      direct children only
 * - "*.ts"          a bare file name pattern also matches in subfolders
 * - "{a,b}.ts"      brace alternatives are supported
 */
export function matchGlob(rel: string, pattern: string): boolean {
  const p = pattern
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  if (p.length === 0) return false;
  const target = rel.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const normalized = p.endsWith("/") ? `${p}**` : p;

  try {
    if (path.posix.matchesGlob(target, normalized)) return true;
    if (!normalized.includes("/")) {
      // A bare pattern such as "*.ts" should find files at any depth.
      return path.posix.matchesGlob(target, `**/${normalized}`);
    }
  } catch {
    return false;
  }
  return false;
}
