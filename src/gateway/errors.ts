/* ==========================================================================
   GATEWAY ERRORS  (src/gateway/errors.ts)
   Turns every possible failure when talking to FreeLLMAPI into one small
   error type, GatewayError, with:
   - kind     : a short label ("offline", "auth", "rate_limit", ...)
   - message  : a plain-English explanation the CLI can print directly
   - retryable: whether trying the same request again could help

   Only this module needs to know about the OpenAI SDK's error classes.
   ========================================================================== */

import OpenAI from "openai";

export type GatewayErrorKind =
  | "offline" // nothing is listening at the base URL
  | "auth" // the gateway rejected our API key
  | "rate_limit" // too many requests (429)
  | "bad_request" // the gateway rejected the request (400/422)
  | "server" // the gateway itself failed (5xx)
  | "timeout" // no first token / no new data within our time limit
  | "aborted" // the user pressed Ctrl+C
  | "unknown";

export interface GatewayErrorOptions {
  status?: number;
  retryable?: boolean;
  cause?: unknown;
}

export class GatewayError extends Error {
  readonly kind: GatewayErrorKind;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(kind: GatewayErrorKind, message: string, options: GatewayErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = "GatewayError";
    this.kind = kind;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

/** True when trying the same request again could reasonably succeed. */
export function isRetryable(error: unknown): boolean {
  return error instanceof GatewayError && error.retryable;
}

/**
 * Convert anything thrown by fetch / the OpenAI SDK into a GatewayError.
 * Aborts and our own timeout errors are handled by the caller, which knows
 * why it aborted; anything that reaches here is a real failure.
 */
export function toGatewayError(error: unknown, baseUrl: string): GatewayError {
  if (error instanceof GatewayError) return error;

  const name = error instanceof Error ? error.name : "";

  if (error instanceof OpenAI.APIUserAbortError || name === "AbortError") {
    return new GatewayError("aborted", "Request stopped.", { cause: error });
  }
  if (name === "TimeoutError" || error instanceof OpenAI.APIConnectionTimeoutError) {
    return new GatewayError(
      "timeout",
      `FreeLLMAPI did not respond in time at ${baseUrl}. The gateway or the upstream model may be slow.`,
      { cause: error },
    );
  }

  if (error instanceof OpenAI.APIConnectionError) {
    // A reset connection is often a one-off; a refused connection means the
    // gateway is not running, which retrying will not fix.
    const code = (error as { code?: string }).code;
    const detail = code ? ` (${code})` : "";
    return new GatewayError(
      "offline",
      `Could not reach FreeLLMAPI at ${baseUrl}${detail}. Is FreeLLMAPI running? Start it, then check the base URL in ~/.harness/config.json.`,
      { cause: error, retryable: code === "ECONNRESET" || code === "UND_ERR_SOCKET" },
    );
  }

  if (error instanceof OpenAI.APIError) {
    const status = error.status;
    const code = (error as { code?: string | null }).code ?? undefined;
    const detail = error.message || "no details";
    if (status === 401 || status === 403) {
      return new GatewayError(
        "auth",
        `FreeLLMAPI rejected the API key (HTTP ${status}). Copy the unified key from the FreeLLMAPI dashboard and run "harness init" again.`,
        { status, cause: error },
      );
    }
    if (status === 429) {
      return new GatewayError(
        "rate_limit",
        "FreeLLMAPI is rate limited right now (HTTP 429). Wait a moment and try again.",
        { status, cause: error },
      );
    }
    if (status === 400 || status === 404 || status === 422) {
      return new GatewayError(
        "bad_request",
        `FreeLLMAPI rejected the request (HTTP ${status}${code ? `, ${code}` : ""}): ${detail}`,
        { status, cause: error },
      );
    }
    if (typeof status === "number" && status >= 500) {
      return new GatewayError(
        "server",
        `FreeLLMAPI returned a server error (HTTP ${status}): ${detail}`,
        { status, cause: error, retryable: true },
      );
    }
    return new GatewayError(
      "unknown",
      `FreeLLMAPI request failed${status ? ` (HTTP ${status})` : ""}: ${detail}`,
      { status, cause: error },
    );
  }

  // Plain fetch() errors (used for /models, which does not go through the SDK).
  const cause = (error as { cause?: { code?: string } }).cause;
  const code = cause?.code;
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EHOSTUNREACH") {
    return new GatewayError(
      "offline",
      `Could not reach FreeLLMAPI at ${baseUrl} (${code}). Is FreeLLMAPI running? Start it, then check the base URL in ~/.harness/config.json.`,
      { cause: error },
    );
  }

  const message = error instanceof Error ? error.message : String(error);
  return new GatewayError("unknown", `Unexpected error talking to FreeLLMAPI: ${message}`, { cause: error });
}
