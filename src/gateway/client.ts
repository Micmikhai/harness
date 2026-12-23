/* ==========================================================================
   GATEWAY CLIENT  (src/gateway/client.ts)
   The front door to FreeLLMAPI. Nothing outside src/gateway/ talks to the
   gateway directly.

   Gateway wraps:
   - an official OpenAI SDK client pointed at FreeLLMAPI's base URL
     (apiKey + baseURL + maxRetries: 0, because FreeLLMAPI already does its
     own provider failover and we never want two layers of retries)
   - listModels(): GET /v1/models, keeping FreeLLMAPI's extra fields such as
     execution_status ("ready" means the model can actually be called)
   - streamChat(): the streaming chat call (implemented in chat.ts)
   ========================================================================== */

import OpenAI from "openai";
import type { HarnessConfig } from "../config.ts";
import type { ChatRequest, ChatResult } from "./chat.ts";
import { streamChat } from "./chat.ts";
import { GatewayError, toGatewayError } from "./errors.ts";

/** One entry from GET /v1/models, reduced to what the CLI needs. */
export interface GatewayModel {
  id: string;
  /** True when FreeLLMAPI says the model can be called right now. */
  ready: boolean;
  /** True for router entries like "auto", "auto:coding" and "fusion". */
  router: boolean;
  contextLength?: number;
  /** Free-text owner / provider name when the gateway supplies one. */
  provider?: string;
  /** Friendly display name FreeLLMAPI ships alongside the id, when present. */
  name?: string;
}

/** Anything that can answer a chat request. The agent loop depends on this
 *  interface rather than the real Gateway, which makes tests easy. */
export interface ChatProvider {
  streamChat(request: ChatRequest): Promise<ChatResult>;
  /** Optional: list models for /models and `harness models`. */
  listModels?(signal?: AbortSignal): Promise<GatewayModel[]>;
}

const REQUEST_TIMEOUT_MS = 15_000;

function joinUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, "");
}

function readNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function readString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

export class Gateway implements ChatProvider {
  readonly config: HarnessConfig;
  readonly client: OpenAI;

  constructor(config: HarnessConfig) {
    this.config = config;
    // maxRetries: 0 - FreeLLMAPI's router already fails over between upstream
    // providers; retrying here would multiply wait times.
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      maxRetries: 0,
    });
  }

  /** List the models the gateway knows about, in the gateway's order. */
  async listModels(signal?: AbortSignal): Promise<GatewayModel[]> {
    const url = joinUrl(this.config.baseUrl, "models");
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          Accept: "application/json",
        },
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw new GatewayError("aborted", "Request stopped.", { cause: error });
      }
      throw toGatewayError(error, this.config.baseUrl);
    }

    if (!response.ok) {
      const body = await readErrorBody(response);
      if (response.status === 401 || response.status === 403) {
        throw new GatewayError(
          "auth",
          `FreeLLMAPI rejected the API key (HTTP ${response.status}). Copy the unified key from the FreeLLMAPI dashboard and run "harness init" again.`,
          { status: response.status },
        );
      }
      throw new GatewayError(
        response.status >= 500 ? "server" : "bad_request",
        `FreeLLMAPI answered ${response.status} for /models${body ? `: ${body}` : ""}.`,
        { status: response.status },
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new GatewayError("unknown", "FreeLLMAPI returned something that is not JSON for /models.", {
        cause: error,
      });
    }

    const data = (payload as { data?: unknown })?.data;
    if (!Array.isArray(data)) return [];

    return data
      .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
      .map((item) => {
        const id = typeof item.id === "string" ? item.id : "";
        // Some gateway builds add execution_status; when it is absent we
        // fall back to FreeLLMAPI's "available" flag, then assume usable.
        const status = readString(item, ["execution_status", "executionStatus", "status"]);
        const available = typeof item.available === "boolean" ? item.available : undefined;
        const topProvider = (item.top_provider ?? item.topProvider) as Record<string, unknown> | undefined;
        const contextLength =
          readNumber(item, ["context_length", "contextLength", "context_window", "contextWindow"]) ??
          (topProvider ? readNumber(topProvider, ["context_length", "contextLength"]) : undefined);
        const name = readString(item, ["name", "display_name", "displayName"]);
        const provider = readString(item, ["owned_by", "ownedBy", "provider", "family"]);
        return {
          id,
          ready: status !== undefined ? status === "ready" && available !== false : available !== undefined ? available : true,
          router: id === "auto" || id === "fusion" || id.startsWith("auto:"),
          ...(contextLength !== undefined ? { contextLength } : {}),
          ...(name ? { name } : {}),
          ...(provider ? { provider } : {}),
        };
      })
      .filter((model) => model.id.length > 0);
  }

  /** Stream one chat completion (see chat.ts for the details). */
  streamChat(request: ChatRequest): Promise<ChatResult> {
    return streamChat(this.client, this.config, request);
  }
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      if (typeof parsed.error === "string") return parsed.error.slice(0, 300);
      if (parsed.error?.message) return parsed.error.message.slice(0, 300);
      if (typeof parsed.message === "string") return parsed.message.slice(0, 300);
    } catch {
      // Not JSON - fall through and show the raw beginning.
    }
    return text.replace(/\s+/g, " ").trim().slice(0, 300);
  } catch {
    return "";
  }
}
