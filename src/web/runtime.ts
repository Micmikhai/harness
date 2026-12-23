/* ==========================================================================
   WEB RUNTIME  (src/web/runtime.ts)
   The glue between the browser and the existing agent. One WebRuntime owns:

   - the current session and the Agent object for it
   - the running turn (one at a time) and its AbortController
   - approval requests: the agent's `ask` function returns a Promise that
     waits here until the browser clicks Allow / Always / Deny
   - a list of connected browsers (Server-Sent Events) and the snapshots of
     state they receive

   The terminal UI and the web UI therefore share the same Agent, tools,
   permissions, database and safety rules. Nothing about the agent changes.
   ========================================================================== */

import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { AgentEvent, TurnResult } from "../agent/events.ts";
import { Agent } from "../agent/loop.ts";
import { configSchema, errorMessage, loadConfig, saveConfig, type HarnessConfig } from "../config.ts";
import { Gateway, type ChatProvider, type GatewayModel } from "../gateway/client.ts";
import { GatewayError } from "../gateway/errors.ts";
import type { SessionRow, SessionStore } from "../session/store.ts";
import type { ApprovalDecision, ApprovalRequest } from "../tools/types.ts";
import type { Mode, Usage } from "../types.ts";
import { buildEntries } from "./entries.ts";
import { detectLocalGateway, readDesktopUnifiedKey } from "./local-gateway.ts";
import type {
  UiConfigInfo,
  UiGatewayDetection,
  UiLiveState,
  UiModel,
  UiSessionInfo,
  UiSessionSummary,
  UiStatePayload,
  UiTool,
} from "./protocol.ts";

const MAX_MESSAGE_CHARS = 50_000;
const MAX_NOTICES = 20;

/** Something a connected browser should hear about. */
export type RuntimeEvent =
  | { type: "state"; data: UiStatePayload }
  | { type: "delta"; kind: "text" | "reasoning"; text: string };

/** Result shape the HTTP layer turns into a JSON response. */
export type WebResult<T extends object = object> = ({ ok: true } & T) | { ok: false; status: number; error: string };

export interface WebRuntimeOptions {
  store: SessionStore;
  /** Real absolute path of the project folder (also the tool path jail). */
  cwd: string;
  /** Folder holding config.json and harness.db. */
  harnessHome: string;
  version: string;
  /** Environment used for config overrides. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Builds the chat provider from a config (tests pass a fake). */
  providerFactory?: (config: HarnessConfig) => ChatProvider;
  /** Applied once to the first session (from --model / --plan). */
  initialModel?: string;
  initialPlan?: boolean;
}

interface PendingApproval {
  id: string;
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
}

function fail(status: number, error: string): { ok: false; status: number; error: string } {
  return { ok: false, status, error };
}

/** Mask a key for display: never enough characters to reuse it. */
export function maskApiKey(key: string): string {
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

/** A readable message for the browser; gateway errors are already friendly. */
export function describeError(error: unknown): string {
  if (error instanceof GatewayError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

export class WebRuntime {
  readonly store: SessionStore;
  readonly cwd: string;
  readonly harnessHome: string;
  readonly version: string;

  private readonly env: NodeJS.ProcessEnv;
  private readonly providerFactory: (config: HarnessConfig) => ChatProvider;

  private config: HarnessConfig | null = null;
  private provider: ChatProvider | null = null;
  private setupError: string | undefined;

  private sessionId: string;
  private agent: Agent | null = null;

  private controller: AbortController | null = null;
  private running = false;
  private compacting = false;

  private pending: PendingApproval | null = null;
  private currentCallId: string | null = null;
  private liveTools = new Map<string, Partial<UiTool>>();
  private draft: { text: string; reasoning: string } | null = null;

  private notices: UiLiveState["notices"] = [];
  private liveError: string | null = null;
  private lastTurn: TurnResult | null = null;

  private readonly listeners = new Set<(event: RuntimeEvent) => void>();

  constructor(options: WebRuntimeOptions) {
    this.store = options.store;
    this.cwd = options.cwd;
    this.harnessHome = options.harnessHome;
    this.version = options.version;
    this.env = options.env ?? process.env;
    this.providerFactory = options.providerFactory ?? ((config) => new Gateway(config));

    this.reloadConfig();

    const latest = this.store.latestSessionForCwd(this.cwd);
    const session =
      latest ?? this.store.createSession({ cwd: this.cwd, model: this.config?.model ?? "auto", mode: "build" });
    this.sessionId = session.id;

    const initialModel = options.initialModel?.trim();
    if (initialModel && !/\s/.test(initialModel)) {
      this.store.updateSession(session.id, { model: initialModel });
    }
    if (options.initialPlan) {
      this.store.updateSession(session.id, { mode: "plan" });
    }
  }

  // -------------------------------------------------------------- config

  private reloadConfig(): void {
    try {
      const config = loadConfig({ home: this.harnessHome, env: this.env });
      this.config = config;
      this.provider = this.providerFactory(config);
      this.setupError = undefined;
    } catch (error) {
      this.config = null;
      this.provider = null;
      const message = errorMessage(error);
      // A missing config file is simply the first-run state: the setup screen
      // already explains what to do, so it should not show a red error banner.
      this.setupError = message.startsWith("No config found at ") ? undefined : message;
    }
  }

  isConfigured(): boolean {
    return this.config !== null;
  }

  // --------------------------------------------------------------- events

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private broadcast(event: RuntimeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A broken browser connection must never break the agent.
      }
    }
  }

  private broadcastState(): void {
    this.broadcast({ type: "state", data: this.state() });
  }

  private broadcastDelta(kind: "text" | "reasoning", text: string): void {
    if (text.length === 0) return;
    this.broadcast({ type: "delta", kind, text });
  }

  // ---------------------------------------------------------------- state

  state(): UiStatePayload {
    const session = this.store.getSession(this.sessionId);
    const sessions = this.store.listSessionsForCwd(this.cwd, 50);
    const config = this.config;

    const live: UiLiveState = {
      running: this.running,
      compacting: this.compacting,
      pendingApproval: this.pending ? { id: this.pending.id, request: this.pending.request } : null,
      notices: [...this.notices],
      error: this.liveError,
      lastTurn: this.lastTurn,
    };

    return {
      version: this.version,
      configured: config !== null,
      cwd: this.cwd,
      folderName: path.basename(this.cwd) || this.cwd,
      harnessHome: this.harnessHome,
      ...(this.setupError ? { setupError: this.setupError } : {}),
      ...(config
        ? {
            configInfo: {
              baseUrl: config.baseUrl,
              model: config.model,
              apiKeyHint: maskApiKey(config.apiKey),
              harnessHome: this.harnessHome,
              cwd: this.cwd,
              maxSteps: config.maxSteps,
              contextTokens: config.contextTokens,
            } satisfies UiConfigInfo,
          }
        : {}),
      session: session ? this.sessionInfo(session) : null,
      sessions: sessions.map(
        (row): UiSessionSummary => ({ id: row.id, title: row.title, mode: row.mode, updatedAt: row.updatedAt }),
      ),
      entries: session ? buildEntries(this.store, session.id, { tools: this.liveTools, draft: this.draft }) : [],
      live,
    };
  }

  private sessionInfo(session: SessionRow): UiSessionInfo {
    return {
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      mode: session.mode,
      model: session.model,
      todos: session.todos,
      summaryActive: Boolean(session.summary && session.summary.trim().length > 0),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      usage: this.store.sessionUsage(session.id),
      messageCount: this.store.getMessageCount(session.id),
      undoable: this.store.latestUndoableTurn(session.id) !== null,
    };
  }

  // ---------------------------------------------------------------- agent

  private requireAgent(): Agent | null {
    if (!this.config || !this.provider) return null;
    if (!this.agent) {
      const provider = this.provider;
      const config = this.config;
      this.agent = new Agent({
        provider,
        store: this.store,
        config,
        sessionId: this.sessionId,
        cwd: this.cwd,
        harnessHome: this.harnessHome,
        ask: (request, signal) => this.askApproval(request, signal),
        emit: (event) => this.onAgentEvent(this.sessionId, event),
      });
    }
    return this.agent;
  }

  private resetLive(): void {
    this.draft = null;
    this.currentCallId = null;
    this.liveTools.clear();
    this.notices = [];
    this.liveError = null;
    this.lastTurn = null;
  }

  private onAgentEvent(sessionId: string, event: AgentEvent): void {
    if (sessionId !== this.sessionId) return;

    switch (event.type) {
      case "step_start":
        this.draft = null;
        this.currentCallId = null;
        this.broadcastState();
        break;

      case "text_delta":
        this.draft ??= { text: "", reasoning: "" };
        this.draft.text += event.text;
        this.broadcastDelta("text", event.text);
        break;

      case "reasoning_delta":
        this.draft ??= { text: "", reasoning: "" };
        this.draft.reasoning += event.text;
        this.broadcastDelta("reasoning", event.text);
        break;

      case "text_end":
        break;

      case "tool_start":
        this.draft = null;
        this.currentCallId = event.call.id;
        this.liveTools.set(event.call.id, { status: "running" });
        this.broadcastState();
        break;

      case "tool_end":
        if (this.currentCallId === event.call.id) this.currentCallId = null;
        // Keep the friendly summary; the audit log now owns status/content.
        this.liveTools.set(event.call.id, { summary: event.summary });
        this.broadcastState();
        break;

      case "mode_change":
        this.broadcastState();
        break;

      case "usage":
        break;

      case "notice":
        this.notices.push({ level: event.level, message: event.message, at: Date.now() });
        if (this.notices.length > MAX_NOTICES) this.notices.splice(0, this.notices.length - MAX_NOTICES);
        this.broadcastState();
        break;

      case "turn_end":
        this.draft = null;
        this.currentCallId = null;
        this.liveTools.clear();
        this.lastTurn = event.result;
        this.broadcastState();
        break;
    }
  }

  // ------------------------------------------------------------ approvals

  private askApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision> {
    return new Promise<ApprovalDecision>((resolve) => {
      if (signal?.aborted) {
        resolve("deny");
        return;
      }
      // Only one question can be open at a time (tools run one by one). If a
      // stale one is still around, close it safely as "deny".
      if (this.pending) {
        const previous = this.pending;
        this.pending = null;
        previous.resolve("deny");
      }

      const id = randomUUID();
      let settled = false;

      const finish = (decision: ApprovalDecision): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (this.pending?.id === id) this.pending = null;
        if (this.currentCallId) {
          const card = this.liveTools.get(this.currentCallId) ?? {};
          this.liveTools.set(this.currentCallId, {
            ...card,
            status: decision === "deny" ? "denied" : "allowed",
          });
        }
        resolve(decision);
        this.broadcastState();
      };
      const onAbort = () => finish("deny");

      this.pending = { id, request, resolve: finish };

      if (this.currentCallId) {
        const card = this.liveTools.get(this.currentCallId) ?? {};
        this.liveTools.set(this.currentCallId, {
          ...card,
          status: "awaiting",
          question: request.question,
          ...(request.preview !== undefined ? { preview: request.preview } : {}),
        });
      }

      signal?.addEventListener("abort", onAbort, { once: true });
      this.broadcastState();
    });
  }

  resolveApproval(id: unknown, decision: unknown): WebResult {
    if (typeof id !== "string" || id.length === 0) return fail(400, "An approval id is required.");
    if (decision !== "allow" && decision !== "always" && decision !== "deny") {
      return fail(400, 'decision must be "allow", "always" or "deny".');
    }
    if (!this.pending || this.pending.id !== id) return fail(404, "That approval request is no longer waiting.");
    if (decision === "always" && this.pending.request.kind !== "tool") {
      return fail(400, "A mode switch cannot be remembered as always.");
    }
    this.pending.resolve(decision);
    return { ok: true };
  }

  // ----------------------------------------------------------------- turns

  submitTurn(text: unknown): WebResult {
    if (typeof text !== "string") return fail(400, "Message must be text.");
    const trimmed = text.trim();
    if (trimmed.length === 0) return fail(400, "Write a message first.");
    if (trimmed.length > MAX_MESSAGE_CHARS) {
      return fail(400, `That message is too long (limit ${MAX_MESSAGE_CHARS} characters).`);
    }
    if (!this.config) return fail(409, "Harness is not set up yet. Add your FreeLLMAPI details first.");
    if (this.running) return fail(409, "A turn is already running. Wait for it to finish or stop it first.");
    if (this.compacting) return fail(409, "The conversation is being compacted right now. Try again in a moment.");

    const agent = this.requireAgent();
    if (!agent) return fail(409, "Harness is not set up yet.");

    const controller = new AbortController();
    this.controller = controller;
    this.running = true;
    this.liveError = null;
    this.lastTurn = null;
    this.notices = [];
    this.draft = null;
    this.liveTools.clear();
    this.currentCallId = null;
    this.broadcastState();

    void this.runTurn(agent, text.replace(/\s+$/, ""), controller);
    return { ok: true };
  }

  private async runTurn(agent: Agent, text: string, controller: AbortController): Promise<void> {
    try {
      await agent.runTurn(text, controller.signal);
    } catch (error) {
      this.liveError = describeError(error);
    } finally {
      if (this.controller === controller) {
        this.controller = null;
        this.running = false;
        this.draft = null;
        this.currentCallId = null;
        this.liveTools.clear();
        this.broadcastState();
      }
    }
  }

  abort(): WebResult {
    if (!this.controller) return fail(409, "Nothing is running right now.");
    this.controller.abort();
    return { ok: true };
  }

  // --------------------------------------------------------- session / model

  setMode(mode: unknown): WebResult {
    if (mode !== "plan" && mode !== "build") return fail(400, 'mode must be "plan" or "build".');
    if (this.running || this.compacting) return fail(409, "Stop the current turn before changing modes.");
    const agent = this.requireAgent();
    if (!agent) return fail(409, "Harness is not set up yet.");
    agent.setMode(mode, "user");
    this.broadcastState();
    return { ok: true };
  }

  setModel(model: unknown): WebResult {
    if (typeof model !== "string") return fail(400, "Model must be text.");
    const name = model.trim();
    if (name.length === 0) return fail(400, "Choose a model first.");
    if (name.length > 200) return fail(400, "That model name is too long.");
    if (/\s/.test(name)) return fail(400, "Model names cannot contain spaces.");
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(name)) return fail(400, "Model names cannot contain control characters.");
    if (this.running || this.compacting) return fail(409, "Stop the current turn before changing models.");
    const agent = this.requireAgent();
    if (!agent) return fail(409, "Harness is not set up yet.");
    agent.setModel(name);
    this.broadcastState();
    return { ok: true };
  }

  async listModels(): Promise<WebResult<{ models: UiModel[] }>> {
    if (!this.provider) return fail(409, "Harness is not set up yet.");
    const list = this.provider.listModels;
    if (!list) return fail(501, "This provider cannot list models.");
    try {
      const models = await list.call(this.provider);
      return {
        ok: true,
        models: models.map(
          (model): UiModel => ({
            id: model.id,
            ready: model.ready,
            router: model.router,
            ...(model.contextLength !== undefined ? { contextLength: model.contextLength } : {}),
            ...(model.provider ? { provider: model.provider } : {}),
            ...(model.name ? { name: model.name } : {}),
          }),
        ),
      };
    } catch (error) {
      return fail(502, describeError(error));
    }
  }

  newSession(input?: unknown): WebResult<{ sessionId: string }> {
    if (this.running || this.compacting) return fail(409, "Stop the current turn first.");

    let mode: Mode = "build";
    if (input !== undefined && input !== null) {
      const requested = typeof input === "object" && !Array.isArray(input) ? (input as { mode?: unknown }).mode : undefined;
      if (requested !== undefined) {
        if (requested !== "plan" && requested !== "build") return fail(400, 'mode must be "plan" or "build".');
        mode = requested;
      }
    }

    const current = this.store.getSession(this.sessionId);
    const created = this.store.createSession({
      cwd: this.cwd,
      model: current?.model ?? this.config?.model ?? "auto",
      mode,
    });
    this.switchTo(created.id);
    return { ok: true, sessionId: created.id };
  }

  selectSession(id: unknown): WebResult<{ sessionId: string }> {
    if (typeof id !== "string" || id.length === 0) return fail(400, "A session id is required.");
    if (this.running || this.compacting) return fail(409, "Stop the current turn first.");
    const session = this.store.getSession(id);
    if (!session || session.cwd !== this.cwd) return fail(404, "That session was not found in this folder.");
    this.switchTo(session.id);
    return { ok: true, sessionId: session.id };
  }

  private switchTo(sessionId: string): void {
    this.sessionId = sessionId;
    this.agent = null;
    this.resetLive();
    this.broadcastState();
  }

  // ------------------------------------------------------------- compact/undo

  async compact(): Promise<WebResult<{ message: string; usage?: Usage; routedVia?: string | null }>> {
    if (!this.config) return fail(409, "Harness is not set up yet.");
    if (this.running) return fail(409, "Wait for the current turn to finish first.");
    if (this.compacting) return fail(409, "The conversation is already being compacted.");
    const agent = this.requireAgent();
    if (!agent) return fail(409, "Harness is not set up yet.");

    const controller = new AbortController();
    this.controller = controller;
    this.compacting = true;
    this.liveError = null;
    this.broadcastState();

    try {
      const result = await agent.compact(controller.signal);
      if (!result.ok) {
        this.liveError = result.message;
        return fail(422, result.message);
      }
      this.notices.push({ level: "info", message: result.message, at: Date.now() });
      return {
        ok: true,
        message: result.message,
        ...(result.usage ? { usage: result.usage } : {}),
        routedVia: result.routedVia ?? null,
      };
    } catch (error) {
      const message = describeError(error);
      this.liveError = message;
      return fail(502, message);
    } finally {
      this.compacting = false;
      if (this.controller === controller) this.controller = null;
      this.broadcastState();
    }
  }

  async undo(): Promise<
    WebResult<{ undone: { restored: string[]; deleted: string[]; failed: { path: string; message: string }[] } | null }>
  > {
    if (this.running || this.compacting) return fail(409, "Stop the current turn before undoing.");
    const agent = this.requireAgent();
    if (!agent) return fail(409, "Harness is not set up yet.");

    try {
      const result = await agent.undo();
      const nothing =
        !result || (result.restored.length === 0 && result.deleted.length === 0 && result.failed.length === 0);
      this.broadcastState();
      if (nothing) return { ok: true, undone: null };
      return {
        ok: true,
        undone: {
          restored: result.restored.map((file) => this.displayPath(file)),
          deleted: result.deleted.map((file) => this.displayPath(file)),
          failed: result.failed.map((failure) => ({
            path: this.displayPath(failure.path),
            message: failure.message,
          })),
        },
      };
    } catch (error) {
      const message = describeError(error);
      this.liveError = message;
      this.broadcastState();
      return fail(500, message);
    }
  }

  // ---------------------------------------------------------------- setup

  /** Look for FreeLLMAPI on this computer so setup can offer one-click connect. */
  async detectGateway(): Promise<WebResult<{ detection: UiGatewayDetection }>> {
    const detection = await detectLocalGateway(this.env, {
      ...(this.config ? { currentBaseUrl: this.config.baseUrl } : {}),
    });
    return { ok: true, detection };
  }

  /** Drop the old agent and point an empty session at the new default model. */
  private activateConfig(): void {
    this.agent = null;
    this.resetLive();
    const session = this.store.getSession(this.sessionId);
    if (session && this.store.getMessageCount(session.id) === 0) {
      this.store.updateSession(session.id, { model: this.config?.model ?? "auto" });
    }
    this.broadcastState();
  }

  setup(input: unknown): WebResult {
    if (this.running || this.compacting) return fail(409, "Stop the current turn first.");

    const raw = (input !== null && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<
      string,
      unknown
    >;
    const schema = z.object({
      baseUrl: z.string().max(2048).url(),
      apiKey: z.string().min(1).max(500).regex(/^\S+$/),
      model: z.string().min(1).max(200).regex(/^\S+$/),
    });
    const parsed = schema.safeParse({
      baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : raw.baseUrl,
      apiKey: typeof raw.apiKey === "string" ? raw.apiKey.trim() : raw.apiKey,
      model: typeof raw.model === "string" ? raw.model.trim() : raw.model,
    });
    if (!parsed.success) {
      const messages = new Set<string>();
      for (const issue of parsed.error.issues) {
        const field = issue.path[0];
        if (field === "baseUrl") messages.add("Enter the FreeLLMAPI base URL (for example http://127.0.0.1:31415/v1).");
        else if (field === "apiKey") messages.add("Paste the unified API key from the FreeLLMAPI dashboard (no spaces).");
        else if (field === "model") messages.add("Enter a default model without spaces (for example auto).");
        else messages.add(issue.message);
      }
      return fail(400, [...messages].join(" "));
    }

    const merged = configSchema.safeParse({ ...(this.config ?? {}), ...parsed.data });
    if (!merged.success) {
      return fail(400, `Those settings are not valid: ${merged.error.issues.map((issue) => issue.message).join("; ")}`);
    }

    try {
      saveConfig(merged.data, { home: this.harnessHome });
    } catch (error) {
      return fail(500, `Could not save the config: ${errorMessage(error)}`);
    }

    this.reloadConfig();
    if (!this.config) return fail(500, this.setupError ?? "The config could not be loaded.");
    this.activateConfig();
    return { ok: true };
  }

  /**
   * One-click connect to the FreeLLMAPI desktop app on this computer.
   * The unified key is read from FreeLLMAPI's own database on the server and
   * never travels to the browser; the gateway is checked before saving.
   */
  async connectLocal(
    input?: unknown,
  ): Promise<WebResult<{ baseUrl: string; model: string; readyModels: number; totalModels: number }>> {
    if (this.running || this.compacting) return fail(409, "Stop the current turn first.");

    const raw = (input !== null && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<
      string,
      unknown
    >;
    const requestedModel = typeof raw.model === "string" ? raw.model.trim() : "";
    if (requestedModel && (requestedModel.length > 200 || /\s/.test(requestedModel))) {
      return fail(400, "Model names cannot contain spaces.");
    }

    const detection = await detectLocalGateway(this.env, { loopbackOnly: true });
    if (!detection.found || !detection.baseUrl) {
      return fail(
        404,
        "FreeLLMAPI is not answering on this computer yet. Open the FreeLLMAPI app, then try again — or type the gateway details by hand.",
      );
    }
    const apiKey = await readDesktopUnifiedKey(this.env);
    if (!apiKey) {
      return fail(
        400,
        "FreeLLMAPI is running, but Harness could not read its unified key automatically. Copy the key from the FreeLLMAPI dashboard and paste it below.",
      );
    }

    const candidate = configSchema.safeParse({
      ...(this.config ?? {}),
      baseUrl: detection.baseUrl,
      apiKey,
      model: requestedModel || "auto",
    });
    if (!candidate.success) {
      return fail(400, `Those settings are not valid: ${candidate.error.issues.map((issue) => issue.message).join("; ")}`);
    }

    let models: GatewayModel[];
    try {
      models = await new Gateway(candidate.data).listModels();
    } catch (error) {
      return fail(401, describeError(error));
    }
    if (models.length === 0) {
      return fail(
        502,
        "FreeLLMAPI answered, but it did not list any models. Add a provider key in the FreeLLMAPI dashboard, then try again.",
      );
    }

    let model = requestedModel;
    if (!model) {
      const previous = this.config?.model;
      const pick =
        models.find((entry) => entry.ready && entry.id === previous) ??
        models.find((entry) => entry.ready && entry.router) ??
        models.find((entry) => entry.ready) ??
        models[0];
      model = pick.id;
    }

    const saved = configSchema.safeParse({ ...candidate.data, model });
    if (!saved.success) {
      return fail(400, `Those settings are not valid: ${saved.error.issues.map((issue) => issue.message).join("; ")}`);
    }

    try {
      saveConfig(saved.data, { home: this.harnessHome });
    } catch (error) {
      return fail(500, `Could not save the config: ${errorMessage(error)}`);
    }

    this.reloadConfig();
    if (!this.config) return fail(500, this.setupError ?? "The config could not be loaded.");
    this.activateConfig();
    return {
      ok: true,
      baseUrl: saved.data.baseUrl,
      model: saved.data.model,
      readyModels: models.filter((entry) => entry.ready).length,
      totalModels: models.length,
    };
  }

  // -------------------------------------------------------------- shutdown

  /** Stop anything running and drop browser listeners. Used on Ctrl+C. */
  dispose(): void {
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      pending.resolve("deny");
    }
    this.controller?.abort();
    this.listeners.clear();
  }

  private displayPath(abs: string): string {
    const relative = path.relative(this.cwd, abs);
    return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)
      ? relative.split(path.sep).join("/")
      : abs;
  }
}
