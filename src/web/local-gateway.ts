/* ==========================================================================
   LOCAL GATEWAY  (src/web/local-gateway.ts)
   Finds the FreeLLMAPI desktop app running on this computer so the setup
   screen can offer a one-click "Connect FreeLLMAPI" button.

   - The FreeLLMAPI desktop app listens on 127.0.0.1:31415 by default and
     writes its chosen port to its own config.json. Older setups may use 3001.
   - Its unified API key lives in the app's SQLite database. The server only
     reads it when the person explicitly asks to connect; it is saved straight
     into Harness's config and never sent back to the browser.
   ========================================================================== */

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type LocalGatewayKind = "freellmapi" | "openai-compatible";

export interface LocalGatewayDetection {
  found: boolean;
  /** Base URL including /v1, e.g. http://127.0.0.1:31415/v1. */
  baseUrl: string | null;
  kind: LocalGatewayKind | null;
  /** The gateway is answering but wants an API key (or rejected the one tried). */
  needsKey: boolean;
  /** The FreeLLMAPI desktop app has a unified key saved on this computer. */
  keyAvailable: boolean;
  /** Only loopback addresses on this machine count as "local". */
  local: boolean;
}

interface Candidate {
  url: string;
  loopback: boolean;
}

interface Probe {
  baseUrl: string;
  kind: LocalGatewayKind;
  needsKey: boolean;
  loopback: boolean;
}

const PROBE_TIMEOUT_MS = 900;
const KNOWN_PORTS = [31415, 3001];

/** Trim a gateway URL and drop trailing slashes; null when it is not http(s). */
export function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** Where the FreeLLMAPI desktop app keeps config.json and freeapi.db. */
export function freeLLMAPIDesktopDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") {
    const appData = env.APPDATA?.trim() || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "FreeLLMAPI");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "FreeLLMAPI");
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  return path.join(configHome, "FreeLLMAPI");
}

/** The port the desktop app last bound, if its config can be read. */
export function readDesktopPort(env: NodeJS.ProcessEnv = process.env): number | null {
  try {
    const file = path.join(freeLLMAPIDesktopDir(env), "config.json");
    if (!existsSync(file)) return null;
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    const port = (parsed as { port?: unknown } | null)?.port;
    return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

/**
 * Read the unified key the FreeLLMAPI desktop app created for local clients.
 * Returns null when the app is not installed or the database cannot be read.
 */
export async function readDesktopUnifiedKey(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const file = path.join(freeLLMAPIDesktopDir(env), "freeapi.db");
  if (!existsSync(file)) return null;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'unified_api_key'").get() as
        | { value?: unknown }
        | undefined;
      const key = typeof row?.value === "string" ? row.value.trim() : "";
      if (key.length === 0 || key.length > 500 || /\s/.test(key)) return null;
      return key;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function candidateGateways(
  env: NodeJS.ProcessEnv,
  currentBaseUrl: string | undefined,
  loopbackOnly: boolean,
  ports: number[] | undefined,
): Candidate[] {
  const list: Candidate[] = [];
  const add = (raw: string | undefined): void => {
    if (!raw) return;
    const url = normalizeBaseUrl(raw);
    if (!url || list.some((entry) => entry.url === url)) return;
    const loopback = isLoopbackUrl(url);
    if (loopbackOnly && !loopback) return;
    list.push({ url, loopback });
  };

  add(env.FREELLMAPI_BASE_URL);
  if (!loopbackOnly) add(currentBaseUrl);
  const knownPorts = ports ?? [readDesktopPort(env), ...KNOWN_PORTS];
  for (const port of knownPorts) {
    if (typeof port === "number") add(`http://127.0.0.1:${port}/v1`);
  }
  return list;
}

function looksLikeFreeLLMAPI(entry: unknown): boolean {
  if (entry === null || typeof entry !== "object") return false;
  const model = entry as Record<string, unknown>;
  return (
    model.owned_by === "freellmapi" ||
    typeof model.execution_status === "string" ||
    typeof model.unavailable_reason === "string" ||
    model.id === "auto" ||
    model.id === "fusion"
  );
}

async function probeGateway(candidate: Candidate, timeoutMs = PROBE_TIMEOUT_MS): Promise<Probe | null> {
  try {
    const response = await fetch(`${candidate.url}/models`, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 200) {
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        return null;
      }
      const data = (payload as { data?: unknown } | null)?.data;
      if (!Array.isArray(data)) return null;
      return {
        baseUrl: candidate.url,
        kind: data.some(looksLikeFreeLLMAPI) ? "freellmapi" : "openai-compatible",
        needsKey: false,
        loopback: candidate.loopback,
      };
    }
    // FreeLLMAPI answers 401 "Invalid API key" when called without its key.
    if (response.status === 401 || response.status === 403) {
      return { baseUrl: candidate.url, kind: "freellmapi", needsKey: true, loopback: candidate.loopback };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Look for a gateway on this computer. Candidates are probed in parallel and
 * the first FreeLLMAPI-looking answer wins; otherwise the first answer wins.
 */
export async function detectLocalGateway(
  env: NodeJS.ProcessEnv = process.env,
  options: { currentBaseUrl?: string; loopbackOnly?: boolean; ports?: number[] } = {},
): Promise<LocalGatewayDetection> {
  const candidates = candidateGateways(env, options.currentBaseUrl, Boolean(options.loopbackOnly), options.ports);
  const keyAvailable = (await readDesktopUnifiedKey(env)) !== null;
  const probes = await Promise.all(candidates.map((candidate) => probeGateway(candidate)));
  const found = probes.filter((probe): probe is Probe => probe !== null);
  const chosen = found.find((probe) => probe.kind === "freellmapi") ?? found[0] ?? null;
  if (!chosen) {
    return { found: false, baseUrl: null, kind: null, needsKey: false, keyAvailable, local: false };
  }
  return {
    found: true,
    baseUrl: chosen.baseUrl,
    kind: chosen.kind,
    needsKey: chosen.needsKey,
    keyAvailable,
    local: chosen.loopback,
  };
}
