/* ==========================================================================
   CONFIG  (src/config.ts)
   Reads settings from ~/.harness/config.json, with a few environment
   variables able to override them. Every field has a safe default except
   the API key, which must be supplied by the user.

   Environment overrides:
     FREELLMAPI_BASE_URL   e.g. http://127.0.0.1:31415/v1
     FREELLMAPI_API_KEY    the unified key from the FreeLLMAPI dashboard
     HARNESS_MODEL         default model (e.g. "auto", "auto:coding")
     HARNESS_HOME          folder for config + database (default ~/.harness)
   ========================================================================== */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

export const DEFAULT_BASE_URL = "http://127.0.0.1:31415/v1";

export const configSchema = z.object({
  baseUrl: z.string().url().default(DEFAULT_BASE_URL),
  apiKey: z.string().min(1, "apiKey is required"),
  model: z.string().min(1).default("auto"),
  /** Hard cap on model calls in one user turn (each call may run tools). */
  maxSteps: z.number().int().min(1).max(50).default(12),
  /** Rough token budget before the conversation is compacted. */
  contextTokens: z.number().int().min(2000).max(2_000_000).default(24_000),
  temperature: z.number().min(0).max(2).default(0.2),
  /** Tool results longer than this are shortened before the model sees them. */
  maxToolResultChars: z.number().int().min(1000).max(200_000).default(24_000),
  firstTokenTimeoutMs: z.number().int().min(5_000).max(600_000).default(90_000),
  idleTimeoutMs: z.number().int().min(5_000).max(600_000).default(60_000),
  /** Default time limit for one bash tool call. */
  bashTimeoutMs: z.number().int().min(5_000).max(600_000).default(120_000),
  shell: z.enum(["auto", "powershell", "pwsh", "cmd", "bash", "sh"]).default("auto"),
});

export type HarnessConfig = z.infer<typeof configSchema>;

/** Thrown when config is missing or invalid. The CLI turns this into advice. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface ConfigEnvironment {
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/** The folder that holds config.json and harness.db. */
export function harnessHome(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string {
  const fromEnv = env.HARNESS_HOME?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(homeDir ?? os.homedir(), ".harness");
}

export function configPathFor(options: ConfigEnvironment = {}): string {
  const env = options.env ?? process.env;
  return path.join(options.home ?? harnessHome(env), "config.json");
}

export function databasePathFor(options: ConfigEnvironment = {}): string {
  const env = options.env ?? process.env;
  return path.join(options.home ?? harnessHome(env), "harness.db");
}

/**
 * Load and validate the config. Throws ConfigError with a plain-English
 * message when the file is missing or a field is wrong.
 */
export function loadConfig(options: ConfigEnvironment = {}): HarnessConfig {
  const env = options.env ?? process.env;
  const home = options.home ?? harnessHome(env);
  const file = path.join(home, "config.json");
  const fileExists = existsSync(file);

  if (!fileExists && !env.FREELLMAPI_API_KEY) {
    throw new ConfigError(`No config found at ${file}. Run "harness init" first.`);
  }

  let fromFile: Record<string, unknown> = {};
  if (fileExists) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("the file does not contain a JSON object");
      }
      fromFile = parsed as Record<string, unknown>;
    } catch (error) {
      throw new ConfigError(`Could not read ${file}: ${errorMessage(error)}. Run "harness init" to rewrite it.`);
    }
  }

  const merged: Record<string, unknown> = { ...fromFile };
  if (env.FREELLMAPI_BASE_URL) merged.baseUrl = env.FREELLMAPI_BASE_URL;
  if (env.FREELLMAPI_API_KEY) merged.apiKey = env.FREELLMAPI_API_KEY;
  if (env.HARNESS_MODEL) merged.model = env.HARNESS_MODEL;

  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Config is not valid (${details}). Run "harness init" to fix it.`);
  }
  return parsed.data;
}

/** Write config.json, readable only by the current user where supported. */
export function saveConfig(config: HarnessConfig, options: ConfigEnvironment = {}): string {
  const env = options.env ?? process.env;
  const home = options.home ?? harnessHome(env);
  mkdirSync(home, { recursive: true });
  const file = path.join(home, "config.json");
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows does not always apply POSIX modes; ignore.
  }
  return file;
}

/** Turn an unknown thrown value into a readable message. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
