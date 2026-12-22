/* ==========================================================================
   PATH SAFETY  (src/tools/paths.ts)
   Two small safety rules applied by every file tool:

   1. The project-folder jail
      Every path the model gives us is resolved, symlinks are followed, and
      the real location must be inside the project folder. "../" tricks and
      symlinks pointing outside are rejected.

   2. Secrets files
      .env, .env.local, private keys, .npmrc and similar files are refused
      even inside the project, and hidden from glob/grep results.
   ========================================================================== */

import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

export class PathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathError";
  }
}

export interface ResolvedPath {
  /** Real absolute path (symlinks resolved as far as the path exists). */
  abs: string;
  /** Path relative to the project folder, using forward slashes ("src/a.ts"). */
  rel: string;
}

const CASE_INSENSITIVE = process.platform === "win32";

function comparable(p: string): string {
  const resolved = path.resolve(p);
  return CASE_INSENSITIVE ? resolved.toLowerCase() : resolved;
}

/** True when `candidate` is the same as, or inside, `root`. */
export function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(comparable(root), comparable(candidate));
  if (rel === "") return true;
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Resolve the project folder once at startup so comparisons use its real path. */
export function realProjectRoot(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Resolve a model-supplied path inside the project folder.
 * Throws PathError if the path escapes the folder or contains a NUL byte.
 */
export function resolveInJail(root: string, input: string): ResolvedPath {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new PathError("Path must not be empty.");
  }
  if (input.includes("\0")) {
    throw new PathError("Path contains a NUL byte.");
  }

  const candidate = path.isAbsolute(input) ? path.resolve(input) : path.resolve(root, input);

  // Find the nearest ancestor that exists, resolve symlinks there, then
  // re-attach the not-yet-existing tail (for files we are about to create).
  let existing = candidate;
  const tail: string[] = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      throw new PathError(`Path "${input}" could not be resolved.`);
    }
    tail.unshift(path.basename(existing));
    existing = parent;
  }

  let realExisting: string;
  try {
    realExisting = realpathSync.native(existing);
  } catch (error) {
    throw new PathError(`Path "${input}" could not be resolved: ${(error as Error).message}`);
  }

  const abs = tail.length > 0 ? path.join(realExisting, ...tail) : realExisting;
  if (!isInside(root, abs)) {
    throw new PathError(`Path "${input}" is outside the project folder (${root}). Tools can only work inside the project.`);
  }
  return { abs, rel: toPosixRelative(root, abs) };
}

/** Convert an absolute path inside root to a forward-slash relative path. */
export function toPosixRelative(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

// ---------------------------------------------------------------- secrets

const SECRET_BASENAME_PATTERNS: RegExp[] = [
  /^\.env(\..+)?$/i, // .env, .env.local, .env.production, ...
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^credentials(\.(json|ya?ml|ini|txt|toml))?$/i,
  /^secrets?(\.(json|ya?ml|ini|txt|toml))?$/i,
  /^service[-_]?account.*\.json$/i,
];

const SECRET_DIRECTORIES = new Set([".ssh", ".aws", ".gnupg", ".azure", ".kube"]);

/** True for files that may contain credentials; tools refuse to read them. */
export function isSecretPath(relOrAbs: string): boolean {
  const segments = relOrAbs.split(/[\\/]+/).filter(Boolean);
  const base = segments[segments.length - 1] ?? "";
  if (SECRET_BASENAME_PATTERNS.some((pattern) => pattern.test(base))) return true;
  // Any parent folder that is a secrets folder (.ssh/id_rsa, .aws/credentials).
  for (let i = 0; i < segments.length - 1; i++) {
    if (SECRET_DIRECTORIES.has(segments[i].toLowerCase())) return true;
  }
  return false;
}

/** Folders glob/grep never descend into. */
export const IGNORED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  "coverage",
  ".turbo",
  ".cache",
  ".parcel-cache",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  "target",
]);

/** Files that are never worth showing to a model. */
export function isIgnoredFile(rel: string): boolean {
  const base = rel.split("/").pop() ?? rel;
  if (base === ".DS_Store" || base === "Thumbs.db" || base === "desktop.ini") return true;
  if (base.endsWith(".lock") || base === "package-lock.json" || base === "pnpm-lock.yaml" || base === "yarn.lock") return true;
  // Common binary-ish extensions.
  return /\.(exe|dll|so|dylib|bin|png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tar|7z|rar|mp3|mp4|mov|wav|ogg|woff2?|ttf|eot|otf|class|jar|pyc|o|a|obj|pdb|wasm)$/i.test(
    base,
  );
}
