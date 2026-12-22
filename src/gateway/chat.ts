/* ==========================================================================
   STREAMING CHAT  (src/gateway/chat.ts)
   Sends one chat-completion request to FreeLLMAPI with the official OpenAI
   SDK, using Server-Sent Events streaming, and puts the pieces back together.

   What the gateway sends us as a stream:
   - tiny text pieces           -> joined into `text`, passed to onText()
   - optional "thinking" pieces -> joined into `reasoning`, passed to onReasoning()
   - tool call fragments        -> joined per `index` into complete tool calls
   - a final usage chunk        -> token counts (with stream_options.include_usage)
   - response headers           -> which provider actually answered (x-routed-via)

   Two safety timers guard every request:
   - first-token timeout : if the model never starts answering
   - idle timeout        : if the stream stalls after it has started
   Either timer aborts the request. A request is retried at most once, and
   only when it fails *before* anything was shown to the user.
   ========================================================================== */

import { randomUUID } from "node:crypto";
import type OpenAI from "openai";
import type { HarnessConfig } from "../config.ts";
import type { ChatMessage, ToolCall, ToolDefinition, Usage } from "../types.ts";
import { GatewayError, isRetryable, toGatewayError } from "./errors.ts";

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  signal?: AbortSignal;
  /** Called for every text fragment as it arrives (for live printing). */
  onText?: (delta: string) => void;
  /** Called for every reasoning/thinking fragment, when the model emits them. */
  onReasoning?: (delta: string) => void;
}

export interface ChatResult {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: Usage | null;
  /** x-routed-via header: the provider/model FreeLLMAPI actually used. */
  routedVia: string | null;
  fallbackAttempts: string | null;
  model: string;
  latencyMs: number;
}

/**
 * Stream one chat completion. Retries once on a retryable failure (5xx or
 * dropped connection) only if no text has been emitted yet.
 */
export async function streamChat(client: OpenAI, config: HarnessConfig, request: ChatRequest): Promise<ChatResult> {
  let emittedAnything = false;
  const tracked: ChatRequest = {
    ...request,
    onText: (delta) => {
      emittedAnything = true;
      request.onText?.(delta);
    },
    onReasoning: (delta) => {
      emittedAnything = true;
      request.onReasoning?.(delta);
    },
  };

  for (let attempt = 0; ; attempt++) {
    if (request.signal?.aborted) throw new GatewayError("aborted", "Request stopped.");
    try {
      return await streamOnce(client, config, tracked);
    } catch (error) {
      const mapped = error instanceof GatewayError ? error : toGatewayError(error, config.baseUrl);
      const canRetry = attempt === 0 && !emittedAnything && isRetryable(mapped) && !request.signal?.aborted;
      if (!canRetry) throw mapped;
      await sleep(350);
    }
  }
}

async function streamOnce(client: OpenAI, config: HarnessConfig, request: ChatRequest): Promise<ChatResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const onUserAbort = () => controller.abort();
  if (request.signal) {
    if (request.signal.aborted) controller.abort();
    else request.signal.addEventListener("abort", onUserAbort, { once: true });
  }

  let timer: NodeJS.Timeout | undefined;
  const armTimer = (ms: number, message: string) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new GatewayError("timeout", message)), ms);
  };
  const disarmTimer = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  let text = "";
  let reasoning = "";
  let finishReason: string | null = null;
  let usage: Usage | null = null;
  let responseModel = request.model;
  let routedVia: string | null = null;
  let fallbackAttempts: string | null = null;
  let chunksSeen = 0;
  const toolAcc = new Map<number, { id: string; name: string; arguments: string }>();

  const params = {
    model: request.model,
    messages: toOpenAIMessages(request.messages),
    stream: true,
    stream_options: { include_usage: true },
    temperature: request.temperature,
    ...(request.tools && request.tools.length > 0 ? { tools: request.tools } : {}),
  } as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming;

  try {
    armTimer(
      config.firstTokenTimeoutMs,
      `FreeLLMAPI sent nothing for ${Math.round(config.firstTokenTimeoutMs / 1000)}s before the first token (model "${request.model}").`,
    );

    const { data: stream, response } = await client.chat.completions
      .create(params, {
        signal: controller.signal,
        headers: { "X-FreeLLM-Task-Type": "code" },
      })
      .withResponse();

    routedVia = response.headers.get("x-routed-via");
    fallbackAttempts = response.headers.get("x-fallback-attempts");

    for await (const rawChunk of stream) {
      if (controller.signal.aborted) throw abortReason(controller, request);
      chunksSeen++;
      // Every chunk is a sign of life: restart the idle timer.
      armTimer(
        config.idleTimeoutMs,
        `FreeLLMAPI stopped sending data for ${Math.round(config.idleTimeoutMs / 1000)}s (stream stalled).`,
      );

      const chunk = rawChunk as unknown as Record<string, unknown>;
      if (typeof chunk.model === "string" && chunk.model.length > 0) responseModel = chunk.model;
      if (chunk.usage && typeof chunk.usage === "object") {
        const mapped = mapUsage(chunk.usage);
        if (mapped) usage = mapped;
      }

      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      for (const rawChoice of choices) {
        if (!rawChoice || typeof rawChoice !== "object") continue;
        const choice = rawChoice as Record<string, unknown>;
        if (typeof choice.finish_reason === "string" && choice.finish_reason) {
          finishReason = choice.finish_reason;
        }
        const delta = choice.delta as Record<string, unknown> | undefined;
        if (!delta || typeof delta !== "object") continue;

        if (typeof delta.content === "string" && delta.content.length > 0) {
          text += delta.content;
          request.onText?.(delta.content);
        }

        const thinking = pickReasoning(delta);
        if (thinking) {
          reasoning += thinking;
          request.onReasoning?.(thinking);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const rawToolDelta of delta.tool_calls) {
            if (!rawToolDelta || typeof rawToolDelta !== "object") continue;
            const toolDelta = rawToolDelta as Record<string, unknown>;
            const index = typeof toolDelta.index === "number" ? toolDelta.index : 0;
            let entry = toolAcc.get(index);
            if (!entry) {
              entry = { id: "", name: "", arguments: "" };
              toolAcc.set(index, entry);
            }
            if (typeof toolDelta.id === "string" && toolDelta.id.length > 0) entry.id = toolDelta.id;
            const fn = toolDelta.function as Record<string, unknown> | undefined;
            if (fn && typeof fn === "object") {
              if (typeof fn.name === "string" && fn.name.length > 0) entry.name += fn.name;
              if (typeof fn.arguments === "string" && fn.arguments.length > 0) entry.arguments += fn.arguments;
            }
          }
        }
      }
    }

    if (controller.signal.aborted) throw abortReason(controller, request);

    if (chunksSeen === 0) {
      throw new GatewayError(
        "server",
        `FreeLLMAPI returned an empty stream for model "${request.model}". The upstream provider may have failed silently; try again.`,
        { retryable: true },
      );
    }

    const toolCalls: ToolCall[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, value]) => value.name.length > 0)
      .map(([, value]) => ({
        id: value.id || `call_${randomUUID().slice(0, 8)}`,
        name: value.name,
        arguments: value.arguments.length > 0 ? value.arguments : "{}",
      }));

    return {
      text,
      reasoning,
      toolCalls,
      finishReason,
      usage,
      routedVia,
      fallbackAttempts,
      model: responseModel,
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    // User abort wins over everything.
    if (request.signal?.aborted) {
      throw new GatewayError("aborted", "Request stopped.", { cause: error });
    }
    // Our own timers abort with a GatewayError as the abort reason.
    if (controller.signal.aborted && controller.signal.reason instanceof GatewayError) {
      throw controller.signal.reason;
    }
    throw toGatewayError(error, config.baseUrl);
  } finally {
    disarmTimer();
    request.signal?.removeEventListener("abort", onUserAbort);
  }
}

function abortReason(controller: AbortController, request: ChatRequest): GatewayError {
  if (request.signal?.aborted) return new GatewayError("aborted", "Request stopped.");
  if (controller.signal.reason instanceof GatewayError) return controller.signal.reason;
  return new GatewayError("aborted", "Request stopped.");
}

/** Some free reasoning models put their thinking in non-standard fields. */
function pickReasoning(delta: Record<string, unknown>): string {
  for (const key of ["reasoning_content", "reasoning"]) {
    const value = delta[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}

function mapUsage(raw: unknown): Usage | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const toNumber = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const promptTokens = toNumber(record.prompt_tokens);
  const completionTokens = toNumber(record.completion_tokens);
  const totalTokens = toNumber(record.total_tokens) || promptTokens + completionTokens;
  return { promptTokens, completionTokens, totalTokens };
}

/** Convert our internal messages into the exact shape the OpenAI SDK expects. */
export function toOpenAIMessages(messages: ChatMessage[]): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  return messages.map((message) => {
    switch (message.role) {
      case "system":
        return { role: "system", content: message.content };
      case "user":
        return { role: "user", content: message.content };
      case "assistant": {
        if (message.toolCalls && message.toolCalls.length > 0) {
          return {
            role: "assistant",
            content: message.content.length > 0 ? message.content : null,
            tool_calls: message.toolCalls.map((call) => ({
              id: call.id,
              type: "function" as const,
              function: { name: call.name, arguments: call.arguments },
            })),
          };
        }
        return { role: "assistant", content: message.content };
      }
      case "tool":
        return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
    }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
