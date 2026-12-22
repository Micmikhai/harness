/* ==========================================================================
   GATEWAY SMOKE TEST  (scripts/smoke-gateway.ts)
   Checks that your FreeLLMAPI gateway really works with Harness, end to end:

     1. GET /v1/models with your key -> which models are ready
     2. one streamed chat completion -> text arrives, usage is reported,
        x-routed-via header is present
     3. (soft) one tool-calling request -> did the model ask for a tool?

   Run it after starting FreeLLMAPI:
       npm run smoke
       npm run smoke -- --model auto:coding
   or against the mock gateway:
       npm run mock        (in another terminal)
       npm run smoke -- --base-url http://127.0.0.1:4010/v1 --api-key test-key

   Exit code 0 = steps 1 and 2 passed. Step 3 is informational only, because
   free models differ a lot in how reliably they call tools.
   ========================================================================== */

import { parseArgs } from "node:util";
import {
  DEFAULT_BASE_URL,
  errorMessage,
  harnessHome,
  loadConfig,
  type HarnessConfig,
} from "../src/config.ts";
import { Gateway } from "../src/gateway/client.ts";
import { GatewayError } from "../src/gateway/errors.ts";
import { toolDefinitionsForMode } from "../src/tools/registry.ts";
import type { ChatMessage } from "../src/types.ts";
import { formatDuration, oneLine } from "../src/util/text.ts";

interface SmokeValues {
  model?: string;
  "base-url"?: string;
  "api-key"?: string;
}

function line(text = ""): void {
  process.stdout.write(text + "\n");
}

function mask(key: string): string {
  return key.length <= 8 ? "••••" : `${key.slice(0, 6)}…${key.slice(-4)}`;
}

async function resolveConfig(): Promise<HarnessConfig> {
  let values: SmokeValues = {};
  try {
    const parsed = parseArgs({
      allowPositionals: false,
      options: {
        model: { type: "string" },
        "base-url": { type: "string" },
        "api-key": { type: "string" },
      },
    });
    values = parsed.values as SmokeValues;
  } catch (error) {
    line(`Bad arguments: ${errorMessage(error)}`);
    line("Usage: npm run smoke -- [--model <name>] [--base-url <url>] [--api-key <key>]");
    process.exit(2);
  }

  // --base-url / --api-key need no saved config at all.
  if (values["base-url"] && values["api-key"]) {
    return {
      ...loadConfigSafeDefaults(),
      baseUrl: values["base-url"],
      apiKey: values["api-key"],
      model: values.model ?? "auto",
    };
  }

  const config = loadConfig();
  if (values.model) config.model = values.model;
  if (values["base-url"]) config.baseUrl = values["base-url"];
  if (values["api-key"]) config.apiKey = values["api-key"];
  return config;
}

function loadConfigSafeDefaults(): HarnessConfig {
  // Only used together with explicit --base-url and --api-key.
  return {
    baseUrl: DEFAULT_BASE_URL,
    apiKey: "",
    model: "auto",
    maxSteps: 12,
    contextTokens: 24_000,
    temperature: 0.2,
    maxToolResultChars: 24_000,
    firstTokenTimeoutMs: 90_000,
    idleTimeoutMs: 60_000,
    bashTimeoutMs: 120_000,
    shell: "auto",
  };
}

async function main(): Promise<number> {
  const config = await resolveConfig();
  line("");
  line(`Harness gateway smoke test`);
  line(`  config    ${harnessHome()}`);
  line(`  base URL  ${config.baseUrl}`);
  line(`  api key   ${mask(config.apiKey)}`);
  line(`  model     ${config.model}`);
  line("");

  const gateway = new Gateway(config);

  // ---- Step 1: models -----------------------------------------------------
  let models;
  try {
    models = await gateway.listModels();
  } catch (error) {
    line(`[FAIL] models: ${errorMessage(error)}`);
    return 1;
  }
  const ready = models.filter((model) => model.ready);
  const routers = ready.filter((model) => model.router).map((model) => model.id);
  line(`[ OK ] models: ${ready.length} ready of ${models.length} listed${routers.length > 0 ? ` (routers: ${routers.join(", ")})` : ""}`);

  // ---- Step 2: streamed chat ---------------------------------------------
  const chatMessages: ChatMessage[] = [
    { role: "system", content: "You are a connection test. Answer in one short sentence." },
    { role: "user", content: "Reply with a short friendly confirmation that the connection works." },
  ];

  let firstTokenMs: number | null = null;
  const started = Date.now();
  let streamed = "";
  try {
    const result = await gateway.streamChat({
      model: config.model,
      messages: chatMessages,
      temperature: 0.2,
      onText: (delta) => {
        if (firstTokenMs === null) firstTokenMs = Date.now() - started;
        streamed += delta;
        process.stdout.write(delta);
      },
    });
    line("");
    line("");
    line(`[ OK ] chat stream`);
    line(`  first token   ${firstTokenMs === null ? "n/a" : formatDuration(firstTokenMs)}`);
    line(`  total         ${formatDuration(result.latencyMs)}`);
    line(`  model         ${result.model}`);
    line(`  routed via    ${result.routedVia ?? "(no x-routed-via header)"}`);
    line(`  fallbacks     ${result.fallbackAttempts ?? "(no x-fallback-attempts header)"}`);
    line(`  finish reason ${result.finishReason ?? "(none)"}`);
    line(`  usage         ${result.usage ? `${result.usage.promptTokens} prompt + ${result.usage.completionTokens} completion = ${result.usage.totalTokens} tokens` : "(gateway sent no usage chunk)"}`);
    line(`  text          ${oneLine(result.text || streamed, 160) || "(empty)"}`);
    if (!result.text.trim()) {
      line("");
      line("[WARN] the model returned empty text. Streaming worked, but this model may be unhealthy; try --model with another id.");
    }
  } catch (error) {
    line("");
    if (error instanceof GatewayError) line(`[FAIL] chat stream (${error.kind}): ${error.message}`);
    else line(`[FAIL] chat stream: ${errorMessage(error)}`);
    return 1;
  }

  // ---- Step 3: tool calling (soft check) ----------------------------------
  line("");
  let sawToolCall = false;
  try {
    const toolResult = await gateway.streamChat({
      model: config.model,
      messages: [
        { role: "system", content: "You are a coding agent. Use the provided tools when asked. Do not explain, just call the tool." },
        { role: "user", content: "Call the glob tool with pattern **/*.ts. Do not write any text." },
      ],
      tools: toolDefinitionsForMode("build"),
      temperature: 0.2,
    });
    sawToolCall = toolResult.toolCalls.length > 0;
    if (sawToolCall) {
      line(`[ OK ] tool calling: model asked for ${toolResult.toolCalls.map((call) => `${call.name}(${oneLine(call.arguments, 80)})`).join(", ")}`);
    } else {
      line("[WARN] tool calling: the model replied with text instead of calling the tool.");
      line(`       parseable tool arguments are required for Harness to edit files; consider a different model (see: npm run smoke -- --model <name>).`);
    }
  } catch (error) {
    line(`[WARN] tool calling: request failed (${error instanceof GatewayError ? `${error.kind}: ` : ""}${errorMessage(error)})`);
  }

  line("");
  line(sawToolCall ? "Smoke test passed (tools work too)." : "Smoke test passed (streaming works; tool calling is not guaranteed with this model).");
  line("");
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    line(`Unexpected error: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
