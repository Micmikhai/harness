/* ==========================================================================
   FILE READ HELPERS  (src/tools/fsutil.ts)
   Small helpers shared by the read / edit / write / grep tools:
   - readTextFile() reads a file and turns "not found", "it is a folder",
     "too big" and "binary file" into readable ToolError messages
   - decodeTextBuffer() understands UTF-8 and UTF-16 (PowerShell redirects
     write UTF-16), and spots binary files by looking for NUL bytes
   - splitLines() handles both \n and \r\n
   ========================================================================== */

import { readFile, stat } from "node:fs/promises";
import { ToolError } from "./types.ts";
import { formatBytes } from "../util/text.ts";

/** Files bigger than this are not read into memory by the tools. */
export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;

export interface DecodedText {
  text: string;
  binary: boolean;
  encoding: "utf8" | "utf16le" | "utf16be";
}

export function decodeTextBuffer(buffer: Buffer): DecodedText {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { text: buffer.subarray(2).toString("utf16le"), binary: false, encoding: "utf16le" };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    swapped.swap16();
    return { text: swapped.toString("utf16le"), binary: false, encoding: "utf16be" };
  }
  // NUL byte in the first 8 KB is the classic sign of a binary file.
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (sample.includes(0)) {
    return { text: "", binary: true, encoding: "utf8" };
  }
  return { text: buffer.toString("utf8"), binary: false, encoding: "utf8" };
}

/** Split text into lines without inventing a phantom last line. */
export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export interface TextFileInfo {
  text: string;
  /** Size on disk in bytes. */
  bytes: number;
}

/**
 * Read a text file for a tool. `label` is how the file is shown in errors
 * (usually the relative path).
 */
export async function readTextFile(abs: string, label: string, maxBytes = MAX_TEXT_FILE_BYTES): Promise<TextFileInfo> {
  let info;
  try {
    info = await stat(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ToolError(`File not found: ${label}`);
    }
    throw new ToolError(`Could not access ${label}: ${(error as Error).message}`);
  }
  if (info.isDirectory()) {
    throw new ToolError(`${label} is a directory. Use the glob tool to list files or read a file inside it.`);
  }
  if (!info.isFile()) {
    throw new ToolError(`${label} is not a regular file.`);
  }
  if (info.size > maxBytes) {
    throw new ToolError(
      `${label} is too large to read (${formatBytes(info.size)}; limit ${formatBytes(maxBytes)}). Use grep to search inside it instead.`,
    );
  }
  let buffer: Buffer;
  try {
    buffer = await readFile(abs);
  } catch (error) {
    throw new ToolError(`Could not read ${label}: ${(error as Error).message}`);
  }
  const decoded = decodeTextBuffer(buffer);
  if (decoded.binary) {
    throw new ToolError(`${label} looks like a binary file, so its text cannot be shown.`);
  }
  return { text: decoded.text, bytes: info.size };
}
