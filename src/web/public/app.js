/* ==========================================================================
   HARNESS HQ  (src/web/public/app.js)
   The office floor + Command Center on top of the real Harness local server.

   - Every teammate is a real session in the existing Harness engine.
   - State arrives as complete snapshots over SSE; text streams as deltas.
   - All user/model text is inserted as DOM text, never innerHTML.
   - Approvals are explicit (allow once / always / deny) and never bypassed.
   ========================================================================== */

import { icon, brandMark } from "/icons.js";
import {
  el, formatNumber, compactNumber, formatDuration, relativeTime,
  hostLabel, toast,
} from "/ui.js";
import {
  ROLE_PRESETS, ROLE_ORDER, AVATARS, AVATAR_COUNT, ACCENT_SWATCHES,
  rolePreset, makeIdentity, cleanName, loadTeamStore, saveTeamStore,
  nextIdentityFor, portraitUrl, CREW_SEED_ROLES,
} from "/team.js";
import { createOffice, seatPercent } from "/office.js";
import { buildConversation, buildTasks, buildActivity, buildOfficeTab, portrait } from "/views.js";

const app = document.getElementById("app");

const ui = {
  data: null,
  els: null,
  es: null,
  connection: "connecting",
  esErrors: 0,
  team: loadTeamStore(),
  tab: "chat",
  composerText: "",
  sending: false,
  approvalBusy: false,
  openTools: new Set(),
  lastError: null,
  dismissedError: null,
  lastApprovalId: null,
  lastSessionId: null,
  modelsOpen: false,
  models: null,
  modelsError: null,
  modelsLoading: false,
  modelFilter: "",
  showOffline: false,
  globalListeners: false,
  stick: true,
  chatFrame: 0,
  office: null,
  onboarding: false,
  hire: null,
  setup: null,
  teamSyncedSignature: null,
  assign: null,
  message: null,
};

// ------------------------------------------------------------------ boot

void boot();

async function boot() {
  try {
    const response = await fetch("/api/state", { headers: { accept: "application/json" } });
    if (response.status === 401) { showExpired(); return; }
    if (!response.ok) throw new Error(`The server answered ${response.status}.`);
    applyState(await response.json(), { initial: true });
    connectEvents();
    setInterval(() => {
      if (ui.data && ui.data.configured && ui.els) {
        updateConnection();
        updateFloorText();
      }
    }, 30_000);
  } catch (error) {
    showFatal(error instanceof Error ? error.message : String(error));
  }
}

function connectEvents() {
  if (ui.es) ui.es.close();
  const source = new EventSource("/api/events");
  ui.es = source;
  source.addEventListener("open", () => { ui.connection = "open"; ui.esErrors = 0; updateConnection(); });
  source.addEventListener("error", () => {
    ui.connection = "closed";
    ui.esErrors += 1;
    updateConnection();
    if (ui.esErrors === 2) {
      fetch("/api/state", { headers: { accept: "application/json" } })
        .then((response) => { if (response.status === 401) showExpired(); })
        .catch(() => {});
    }
  });
  source.addEventListener("state", (event) => {
    try { applyState(JSON.parse(event.data)); } catch { /* next snapshot will fix it */ }
  });
  source.addEventListener("delta", (event) => {
    try {
      const delta = JSON.parse(event.data);
      appendDelta(delta.kind, delta.text);
    } catch { /* ignore malformed delta */ }
  });
}

async function refreshState() {
  try {
    const response = await fetch("/api/state", { headers: { accept: "application/json" } });
    if (response.status === 401) { showExpired(); return; }
    if (response.ok) applyState(await response.json());
  } catch { /* SSE will catch up */ }
}

async function postAction(path, body = {}, options = {}) {
  try {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status === 401) { showExpired(); return { ok: false, error: "Access expired." }; }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (!response.ok || !payload || payload.ok !== true) {
      const message = (payload && payload.error) || `The server answered ${response.status}.`;
      if (!options.silent) toast(message, "error");
      return { ok: false, error: message };
    }
    return payload;
  } catch {
    const message = "Could not reach the local Harness server.";
    if (!options.silent) toast(message, "error");
    return { ok: false, error: message };
  }
}

// ------------------------------------------------------------------ state -> UI

function applyState(data, options = {}) {
  const previousSession = ui.lastSessionId;
  ui.data = data;

  if (!data.configured) {
    teardownOffice();
    ui.els = null;
    ui.modelsOpen = false;
    renderSetup(data);
    return;
  }

  if (ui.setup) ui.setup = null;
  reconcileTeam(data);
  void syncTeamNow();

  const sessionId = data.session ? data.session.id : null;
  const switched = previousSession !== sessionId;
  ui.lastSessionId = sessionId;

  if (!ui.els) renderShell();
  if (switched) {
    ui.composerText = "";
    ui.openTools.clear();
    ui.stick = true;
    ui.modelsOpen = false;
    closeHireModal();
    if (ui.els.textarea) ui.els.textarea.value = "";
    if (ui.els.scroll) ui.els.scroll.scrollTop = 0;
  }

  if (data.live.error !== ui.lastError) { ui.lastError = data.live.error; ui.dismissedError = null; }
  const approvalId = data.live.pendingApproval ? data.live.pendingApproval.id : null;
  if (approvalId && approvalId !== ui.lastApprovalId) ui.tab = "chat";
  ui.lastApprovalId = approvalId;

  updateTopbar();
  updateAgentHeader();
  updateTabs();
  renderTabBody();
  updateApproval();
  updateErrorBanner();
  updateComposer();
  updateRoster();
  updateFloors();
  updateModelPopover();

  maybeSeedOffice(data, options);
  if (options.initial) {
    ui.stick = true;
    scrollChatToBottom();
    focusComposer();
  }
}

function reconcileTeam(data) {
  const ids = data.sessions.map((session) => session.id);
  const idSet = new Set(ids);
  let changed = false;

  for (const id of Object.keys(ui.team.identities)) {
    if (!idSet.has(id)) { delete ui.team.identities[id]; changed = true; }
  }
  const order = ui.team.order.filter((id) => idSet.has(id));
  if (order.length !== ui.team.order.length) changed = true;
  for (const id of ids) {
    if (!order.includes(id)) { order.push(id); changed = true; }
  }
  ui.team.order = order;

  const currentId = data.session ? data.session.id : null;
  const sequence = currentId ? [currentId, ...ids.filter((id) => id !== currentId)] : ids;
  const takenNames = new Set(Object.values(ui.team.identities).map((identity) => identity.name.toLowerCase()));
  for (const id of sequence) {
    if (ui.team.identities[id]) continue;
    const usedRoles = new Set(Object.values(ui.team.identities).map((identity) => identity.roleId));
    let identity;
    if (!usedRoles.has("lead")) {
      const preset = ROLE_PRESETS.lead;
      identity = makeIdentity({ roleId: "lead", name: preset.defaultName, avatar: preset.avatar, accent: preset.color });
    } else {
      identity = nextIdentityFor(ui.team, takenNames);
    }
    ui.team.identities[id] = identity;
    takenNames.add(identity.name.toLowerCase());
    changed = true;
  }

  // Keep the orchestrator (lead) at the front of the roster and on desk one.
  const lead = Object.entries(ui.team.identities).find(([id, identity]) => identity.roleId === "lead" && idSet.has(id));
  if (lead) {
    const nextOrder = [lead[0], ...ui.team.order.filter((id) => id !== lead[0])];
    if (nextOrder.join("|") !== ui.team.order.join("|")) {
      ui.team.order = nextOrder;
      changed = true;
    }
  }
  if (changed) saveTeamStore(ui.team);
}

/** Send the roster names and roles so the backend prompts can use them. */
function syncTeamNow() {
  if (!ui.data || !ui.data.configured) return Promise.resolve({ ok: true });
  const members = orderedSessions().map((session) => {
    const identity = identityFor(session.id);
    return { id: session.id, name: identity.name, roleId: identity.roleId };
  });
  const signature = members.map((member) => `${member.id}:${member.name}:${member.roleId}`).join("|");
  if (signature === ui.teamSyncedSignature) return Promise.resolve({ ok: true });
  ui.teamSyncedSignature = signature;
  return postAction("/api/team/sync", { members }, { silent: true }).then((result) => {
    if (!result.ok) ui.teamSyncedSignature = null;
    return result;
  });
}

function maybeSeedOffice(data, options) {
  if (ui.onboarding) return;
  const fresh = !ui.team.seeded && data.sessions.length === 1 && data.session &&
    data.session.messageCount === 0 && (data.entries || []).length === 0 &&
    !data.session.undoable && !data.live.running && !data.live.compacting;
  if (fresh) {
    ui.team.seeded = true;
    saveTeamStore(ui.team);
    void seedOffice(data.session.id);
  } else if (!ui.team.seeded) {
    ui.team.seeded = true;
    saveTeamStore(ui.team);
  }
}

async function seedOffice(originalId) {
  ui.onboarding = true;
  updateTopbar();
  try {
    for (let i = 0; i < CREW_SEED_ROLES.length; i += 1) {
      const created = await postAction("/api/session/new", { mode: "build" }, { silent: true });
      if (!created.ok) break;
    }
  } finally {
    await postAction("/api/session/select", { id: originalId }, { silent: true });
    await refreshState();
    ui.onboarding = false;
    updateTopbar();
    toast("Your team is in! Say hello to Nova.", "success");
    scrollChatToBottom();
    focusComposer();
  }
}

function appendDelta(kind, text) {
  if (!ui.data || !ui.data.configured || typeof text !== "string") return;
  if (kind !== "text" && kind !== "reasoning") return;
  const entries = ui.data.entries;
  let draft = [...entries].reverse().find((entry) => entry.kind === "assistant" && entry.id === "live");
  if (!draft) {
    draft = { kind: "assistant", id: "live", text: "", reasoning: "", tools: [], at: Date.now() };
    entries.push(draft);
  }
  if (kind === "text") draft.text = (draft.text || "") + text;
  else draft.reasoning = (draft.reasoning || "") + text;
  if (ui.chatFrame) return;
  ui.chatFrame = requestAnimationFrame(() => {
    ui.chatFrame = 0;
    if (!ui.data || !ui.data.configured || !ui.els) return;
    if (ui.tab === "chat") renderTabBody();
    updateRoster();
    updateTopbar();
    updateFloors();
  });
}

// ------------------------------------------------------------------ helpers

function orderedSessions() {
  const data = ui.data;
  if (!data) return [];
  const byId = new Map(data.sessions.map((session) => [session.id, session]));
  const list = [];
  for (const id of ui.team.order) {
    if (byId.has(id)) { list.push(byId.get(id)); byId.delete(id); }
  }
  for (const session of byId.values()) list.push(session);
  return list;
}

function identityFor(sessionId) {
  return ui.team.identities[sessionId] || makeIdentity({ roleId: "custom" });
}

function currentIdentity() {
  return identityFor(ui.data && ui.data.session ? ui.data.session.id : "");
}

function agentState(data) {
  const live = data.live;
  if (live.pendingApproval) return { key: "awaiting", label: "Needs your OK", dot: "gold" };
  if (live.running) return { key: "working", label: "Working on it", dot: "green" };
  if (live.compacting) return { key: "working", label: "Tidying context", dot: "green" };
  if (live.teamBusy) return { key: "working", label: "On the Team line", dot: "green" };
  if (data.session && data.session.messageCount > 0) return { key: "idle", label: "At their desk", dot: "gray" };
  return { key: "fresh", label: "Ready to help", dot: "gray" };
}

function isBusy() {
  return Boolean(ui.data && (ui.data.live.running || ui.data.live.compacting || ui.data.live.teamBusy));
}

/** Routers fan out to other models, so they cannot be assigned for the Team line. */
function isSpecificModelId(id) {
  return !/^(auto|fusion)(:|$)/i.test(String(id || "").trim());
}

function assignmentFor(sessionId) {
  const map = ui.data && ui.data.teamAssignments ? ui.data.teamAssignments : {};
  return map[sessionId] || null;
}

function closeModelPopover() {
  if (!ui.modelsOpen) return;
  ui.modelsOpen = false;
  updateModelPopover();
}

function focusComposer() {
  if (ui.els && ui.els.textarea && ui.tab === "chat" && window.matchMedia("(min-width: 760px)").matches) {
    ui.els.textarea.focus({ preventScroll: true });
  }
}

// ------------------------------------------------------------------ shell

function renderShell() {
  teardownOffice();
  app.className = "hq";
  app.dataset.screen = "app";
  app.replaceChildren();
  ui.setup = null;
  ui.composerText = "";
  ui.stick = true;

  const brand = el("div", { class: "brand" },
    el("span", { class: "brand-mark", "aria-hidden": "true" }, brandMark(36)),
    el("div", { class: "brand-text" },
      el("h1", { text: "Harness HQ" }),
      el("span", { text: "The Floor" })));

  const floorStatus = el("div", { class: "floor-status-pill" });
  const contextPill = el("div", { class: "stat-pill context-pill", title: "Rough estimate: the last turn's prompt tokens against the configured context window." });
  const tokenPill = el("div", { class: "stat-pill" });
  const messagePill = el("div", { class: "stat-pill hide-small" });
  const stats = el("div", { class: "top-stats" }, floorStatus, contextPill, tokenPill, messagePill);

  const conn = el("span", { class: "conn-pill", title: "Live updates from the local Harness server" });
  const undoButton = el("button", { class: "icon-btn", type: "button", title: "Undo the last turn's file changes", "aria-label": "Undo last turn's file changes" }, icon("undo", 17));
  const compactButton = el("button", { class: "icon-btn", type: "button", title: "Summarise older messages", "aria-label": "Compact conversation" }, icon("compact", 17));
  const actions = el("div", { class: "top-actions" }, conn, undoButton, compactButton);
  const topbar = el("header", { class: "topbar" }, brand, stats, actions);

  const canvas = el("canvas", { id: "office-canvas", "aria-label": "Isometric pixel-art office floor. Use the roster below or the teammate list to switch desks." });
  const floorLabels = el("div", { class: "floor-labels" });
  const floorBadge = el("div", { class: "floor-badge" }, el("span", { class: "live-dot", "aria-hidden": "true" }), el("span", { text: "THE FLOOR" }));
  const floorBubble = el("div", { class: "floor-bubble", hidden: true });
  const floorHint = el("div", { class: "floor-hint", text: "Click a teammate or their desk to switch conversations." });
  const floorFrame = el("div", { class: "floor-frame" }, canvas, floorBadge, floorLabels, floorBubble, floorHint);
  const floorPanel = el("section", { class: "floor-panel", "aria-label": "Office floor" }, floorFrame);
  floorFrame.addEventListener("click", (event) => {
    if (event.target === canvas || event.target === floorFrame) closeModelPopover();
  });

  const agentHead = el("div", { class: "agent-head", id: "agent-head" });
  const tabbar = el("div", { class: "tabbar", role: "tablist", "aria-label": "Command Center sections" });
  const scroll = el("div", { class: "panel-scroll", id: "panel-scroll", tabindex: "0" });
  const approvalHost = el("div", { class: "approval-host", hidden: true });
  const errorHost = el("div", { class: "error-banner", hidden: true });
  const textarea = el("textarea", { class: "composer-input", rows: 1, placeholder: "Message your teammate…", "aria-label": "Message", spellcheck: "false" });
  const sendButton = el("button", { class: "send-btn", type: "button", "aria-label": "Send message" }, icon("send", 18));
  const composer = el("div", { class: "composer" }, textarea, sendButton);
  const hintMode = el("span", { class: "hint-mode" });
  const hintKeys = el("span", { class: "hint-keys", text: "Enter to send · Shift+Enter for a new line" });
  const composerHint = el("div", { class: "composer-hint" }, hintMode, hintKeys);
  const composerArea = el("footer", { class: "composer-area" }, approvalHost, errorHost, composer, composerHint);
  const popover = el("div", { id: "model-popover", class: "model-popover", hidden: true, role: "dialog", "aria-label": "Choose a model" });
  const commandCenter = el("aside", { class: "command-center", id: "command-center", "aria-label": "Command Center" },
    agentHead, tabbar, scroll, composerArea, popover);

  const main = el("main", { class: "hq-grid" }, floorPanel, commandCenter);

  const rosterTitle = el("div", { class: "roster-title" }, el("span", { class: "roster-kicker", text: "The team" }), el("span", { class: "roster-count" }));
  const addButton = el("button", { class: "btn soft small add-agent-top", type: "button" }, icon("plus", 14), el("span", { text: "Hire teammate" }));
  const rosterHead = el("div", { class: "roster-head" }, rosterTitle, addButton);
  const roster = el("div", { class: "roster-scroll", id: "roster" });
  const rosterBar = el("footer", { class: "roster-bar", "aria-label": "Agent roster" }, rosterHead, roster);

  const modalRoot = el("div", { id: "modal-root" });
  const shell = el("div", { class: "hq-shell" }, topbar, main, rosterBar, modalRoot);
  app.replaceChildren(shell);

  ui.els = {
    shell, floorStatus, contextPill, tokenPill, messagePill, conn, undoButton, compactButton,
    canvas, floorLabels, floorBubble, floorHint, floorFrame,
    agentHead, tabbar, scroll, approvalHost, errorHost, textarea, sendButton, hintMode, composerArea, popover, roster, rosterTitle, addButton,
  };

  // --------------------------------------------------------------- listeners

  undoButton.addEventListener("click", () => void undoLastTurn());
  compactButton.addEventListener("click", () => void compactConversation());
  addButton.addEventListener("click", () => openHireModal());
  sendButton.addEventListener("click", () => {
    if (ui.data && (ui.data.live.running || ui.data.live.teamBusy)) void stopTurn();
    else void sendMessage();
  });
  textarea.addEventListener("input", () => {
    ui.composerText = textarea.value;
    autoSizeTextarea();
    updateSendState();
  });
  textarea.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (ui.data && (ui.data.live.running || ui.data.live.teamBusy)) return;
      void sendMessage();
    }
  });
  scroll.addEventListener("scroll", () => { ui.stick = nearBottom(); });
  tabbar.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("button[data-tab]") : null;
    if (button) switchTab(button.dataset.tab);
  });
  tabbar.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const tabs = [...tabbar.querySelectorAll("button[data-tab]")];
    const index = tabs.findIndex((button) => button.dataset.tab === ui.tab);
    if (index < 0) return;
    event.preventDefault();
    const next = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    switchTab(next.dataset.tab);
    next.focus();
  });

  const office = createOffice(canvas, {
    onSelect(sessionId) {
      if (sessionId === ui.lastSessionId) return;
      void selectSession(sessionId);
    },
  });
  ui.office = office;

  if (!ui.globalListeners) {
    ui.globalListeners = true;
    document.addEventListener("click", (event) => {
      if (!ui.modelsOpen || !ui.els) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (ui.els.popover.contains(target) || (target instanceof Element && target.closest(".model-btn"))) return;
      closeModelPopover();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (ui.hire) closeHireModal();
      else if (ui.assign) closeAssignModal();
      else if (ui.message) closeMessageModal();
      else if (ui.modelsOpen) closeModelPopover();
    });
  }
}

function teardownOffice() {
  if (ui.office) { ui.office.destroy(); ui.office = null; }
}

function switchTab(tab) {
  if (!["chat", "tasks", "activity", "office"].includes(tab)) return;
  ui.tab = tab;
  closeModelPopover();
  updateTabs();
  renderTabBody();
  updateComposer();
  if (tab === "chat") { ui.stick = true; scrollChatToBottom(); focusComposer(); }
}

// ------------------------------------------------------------------ topbar

function updateTopbar() {
  const data = ui.data;
  const els = ui.els;
  if (!data || !els) return;
  const session = data.session;
  const info = data.configInfo;
  const busy = isBusy();
  const working = data.live.running || data.live.compacting;

  let statusText;
  if (ui.onboarding) {
    statusText = "Setting up the office…";
  } else if (data.live.pendingApproval) {
    statusText = "Waiting for your OK";
  } else if (data.live.running) {
    statusText = `${currentIdentity().name} is working`;
  } else if (data.live.teamBusy) {
    statusText = "On the Team line";
  } else if (data.live.compacting) {
    statusText = "Tidying up the context";
  } else {
    const finished = (data.entries || []).some((entry) => entry.kind === "assistant");
    statusText = finished ? "All quiet on the floor" : "The office is open";
  }
  els.floorStatus.replaceChildren(
    el("span", { class: `live-dot ${data.live.pendingApproval ? "gold" : working ? "green" : "soft"}`, "aria-hidden": "true" }),
    el("span", { text: statusText }));
  els.floorStatus.className = `floor-status-pill${data.live.pendingApproval ? " waiting" : working ? " busy" : ""}`;

  const contextWindow = info ? info.contextTokens : 0;
  const promptTokens = data.live.lastTurn ? data.live.lastTurn.usage.promptTokens : session ? session.usage.promptTokens : 0;
  const pct = contextWindow > 0 ? Math.min(100, Math.round((promptTokens / contextWindow) * 100)) : 0;
  els.contextPill.replaceChildren(
    el("span", { class: "pill-label", text: "Context" }),
    el("span", { class: "meter", "aria-hidden": "true" }, el("span", { style: { width: `${Math.max(pct, promptTokens > 0 ? 4 : 0)}%` } })),
    el("span", { class: "pill-value", text: `${pct}%` }));

  els.tokenPill.replaceChildren(
    el("span", { class: "pill-label", text: "Tokens" }),
    el("span", { class: "pill-value", text: compactNumber(session ? session.usage.totalTokens : 0) }));
  els.messagePill.replaceChildren(
    el("span", { class: "pill-label", text: "Messages" }),
    el("span", { class: "pill-value", text: formatNumber(session ? session.messageCount : 0) }));

  els.undoButton.disabled = busy || !session || !session.undoable;
  els.compactButton.disabled = busy || !session || session.messageCount < 2;
  const addDisabled = busy || ui.onboarding;
  els.addButton.disabled = addDisabled;
  els.addButton.title = addDisabled ? "Finish the current turn before hiring someone new." : "Hire a new teammate";
  updateConnection();
}

function updateConnection() {
  const els = ui.els;
  if (!els) return;
  const state = ui.connection;
  els.conn.className = `conn-pill ${state === "open" ? "live" : "down"}`;
  els.conn.replaceChildren(
    el("span", { class: "conn-dot", "aria-hidden": "true" }),
    el("span", { text: ui.onboarding ? "Setup" : state === "open" ? "Live" : state === "closed" ? "Reconnecting" : "Connecting" }));
}

// ------------------------------------------------------------------ command center

function updateAgentHeader() {
  const data = ui.data;
  const els = ui.els;
  if (!data || !els) return;
  const session = data.session;
  const identity = currentIdentity();
  const preset = rolePreset(identity.roleId);
  const status = agentState(data);
  const busy = isBusy();
  const modelName = session ? session.model : (data.configInfo ? data.configInfo.model : "auto");
  const mode = session ? session.mode : "build";

  const statusChip = el("span", { class: `status-chip ${status.key}` },
    el("span", { class: `status-dot ${status.dot}`, "aria-hidden": "true" }), el("span", { text: status.label }));

  const modelButton = el("button", {
    class: "model-btn", type: "button", disabled: busy || !session,
    title: busy ? "Finish the current turn before changing models" : "Change model",
    "aria-expanded": String(ui.modelsOpen),
  }, icon("sparkles", 14), el("span", { class: "model-name", text: modelName }), icon("chevron", 13));

  const planBtn = el("button", {
    class: `mode-btn${mode === "plan" ? " active" : ""}`, type: "button", role: "radio", "aria-checked": String(mode === "plan"),
    disabled: busy || !session, title: "Plan mode is read-only",
  }, el("span", { text: "Plan" }));
  const buildBtn = el("button", {
    class: `mode-btn${mode === "build" ? " active" : ""}`, type: "button", role: "radio", "aria-checked": String(mode === "build"),
    disabled: busy || !session, title: "Build mode can edit files and run commands with your approval",
  }, el("span", { text: "Build" }));
  planBtn.addEventListener("click", () => void changeMode("plan"));
  buildBtn.addEventListener("click", () => void changeMode("build"));
  modelButton.addEventListener("click", (event) => { event.stopPropagation(); if (!busy) toggleModels(); });

  els.agentHead.replaceChildren(
    portrait(identity, 48, "agent-avatar"),
    el("div", { class: "agent-title" },
      el("div", { class: "agent-name-line" }, el("h2", { text: identity.name }), statusChip),
      el("div", { class: "agent-role-line" },
        el("span", { text: preset.label }),
        el("span", { class: "dot-sep", text: "·" }),
        el("span", { class: "agent-heading", text: session ? session.title : "New session" }))),
    el("div", { class: "agent-controls" },
      modelButton,
      el("div", { class: "mode-switch", role: "radiogroup", "aria-label": "Agent mode" }, planBtn, buildBtn)));
}

function updateTabs() {
  const data = ui.data;
  const els = ui.els;
  if (!data || !els) return;
  const session = data.session;
  const todoCount = session ? (session.todos || []).length : 0;
  const pending = Boolean(data.live.pendingApproval);
  const defs = [
    ["chat", "Chat", "chat"],
    ["tasks", "Tasks", "tasks"],
    ["activity", "Activity", "activity"],
    ["office", "Office", "office"],
  ];
  els.tabbar.replaceChildren(...defs.map(([id, label, iconName]) => {
    const active = ui.tab === id;
    const badge = id === "tasks" && todoCount > 0 ? el("span", { class: "tab-badge", text: String(todoCount) })
      : id === "chat" && pending ? el("span", { class: "tab-badge alert", text: "!" }) : null;
    return el("button", {
      class: `tab-btn${active ? " active" : ""}`, type: "button", role: "tab", id: `tab-${id}`,
      "aria-selected": String(active), "aria-controls": "panel-scroll", tabindex: active ? "0" : "-1", "data-tab": id,
    }, icon(iconName, 16), el("span", { text: label }), badge);
  }));
}

function actions() {
  return {
    toggleTool(id) {
      if (ui.openTools.has(id)) ui.openTools.delete(id);
      else ui.openTools.add(id);
      renderTabBody();
    },
    suggest(text) {
      if (ui.data && ui.data.live.running) return;
      ui.tab = "chat";
      updateTabs();
      renderTabBody();
      void sendMessage(text);
    },
    selectSession(id) { void selectSession(id); },
    openHire() { openHireModal(); },
    assignModel(id) { openAssignModal(id); },
    clearAssignment(id) { void clearTeamAssignment(id); },
    messageTeammate(id) { openMessageModal(id); },
    async reconnectLocal() {
      if (!ui.data || isBusy()) return;
      const model = ui.data.session ? ui.data.session.model : "";
      const result = await postAction("/api/connect-local", model ? { model } : {});
      if (!result.ok) return;
      ui.models = null;
      ui.modelsError = null;
      await refreshState();
      toast(`Connected to FreeLLMAPI · ${result.readyModels} of ${result.totalModels} models ready.`, "success");
    },
  };
}

function renderTabBody() {
  const data = ui.data;
  const els = ui.els;
  if (!data || !els || !data.configured) return;
  const session = data.session;
  const identity = currentIdentity();
  const scroll = els.scroll;
  const wasChat = scroll.classList.contains("chat-scroll");
  const previousTop = scroll.scrollTop;
  const stick = ui.stick;

  scroll.className = `panel-scroll${ui.tab === "chat" ? " chat-scroll" : ` tab-${ui.tab}`}`;
  scroll.setAttribute("aria-labelledby", `tab-${ui.tab}`);

  if (ui.tab === "chat") {
    const conversation = el("div", { class: "conversation", role: "log", "aria-live": "polite", "aria-label": "Conversation with " + identity.name });
    conversation.append(buildConversation({ data, identity, ui, actions: actions() }));
    scroll.replaceChildren(conversation);
    if (!wasChat || stick) requestAnimationFrame(() => { scroll.scrollTop = scroll.scrollHeight; });
    else scroll.scrollTop = previousTop;
  } else if (ui.tab === "tasks") {
    const frag = buildTasks(session || { todos: [] }, actions());
    scroll.replaceChildren(el("div", { class: "tab-panel" }, frag));
    scroll.scrollTop = 0;
  } else if (ui.tab === "activity") {
    scroll.replaceChildren(el("div", { class: "tab-panel" }, buildActivity(data, identity)));
    scroll.scrollTop = 0;
  } else {
    scroll.replaceChildren(el("div", { class: "tab-panel" },
      buildOfficeTab({ data, identities: ui.team.identities, orderedSessions: orderedSessions(), actions: actions() })));
    scroll.scrollTop = 0;
  }
}

function nearBottom() {
  const elScroll = ui.els ? ui.els.scroll : null;
  if (!elScroll) return true;
  return elScroll.scrollHeight - elScroll.scrollTop - elScroll.clientHeight < 90;
}

function scrollChatToBottom() {
  const scroll = ui.els ? ui.els.scroll : null;
  if (!scroll || ui.tab !== "chat") return;
  scroll.scrollTop = scroll.scrollHeight;
}

// ------------------------------------------------------------------ composer & actions

function updateComposer() {
  const data = ui.data;
  const els = ui.els;
  if (!data || !els) return;
  const session = data.session;
  const identity = currentIdentity();
  const busy = isBusy();
  const approvalPending = Boolean(data.live.pendingApproval);
  els.composerArea.hidden = ui.tab !== "chat";

  els.textarea.disabled = busy || ui.sending;
  els.textarea.placeholder = approvalPending
    ? "Answer the permission request above to continue…"
    : data.live.teamBusy && !data.live.running
      ? "On the Team line — wait for the reply…"
      : `Message ${identity.name}…`;
  if (els.textarea.value !== ui.composerText) els.textarea.value = ui.composerText;
  autoSizeTextarea();

  const mode = session ? session.mode : "build";
  els.hintMode.textContent = mode === "plan"
    ? "Plan mode · read-only; Build asks first"
    : "Build mode · edits and commands ask for your approval";
  els.hintMode.className = `hint-mode ${mode}`;
  updateSendState();
}

function updateSendState() {
  const els = ui.els;
  if (!els || !ui.data) return;
  const running = ui.data.live.running || ui.data.live.teamBusy;
  const compacting = ui.data.live.compacting;
  if (running) {
    els.sendButton.replaceChildren(icon("stop", 17));
    els.sendButton.className = "send-btn stop";
    els.sendButton.disabled = false;
    els.sendButton.setAttribute("aria-label", "Stop the current work");
    els.sendButton.title = "Stop the current work";
  } else {
    els.sendButton.replaceChildren(icon("send", 18));
    els.sendButton.className = "send-btn";
    const empty = ui.composerText.trim().length === 0;
    els.sendButton.disabled = compacting || ui.sending || empty;
    els.sendButton.setAttribute("aria-label", "Send message");
    els.sendButton.title = "Send message";
  }
}

function autoSizeTextarea() {
  const ta = ui.els ? ui.els.textarea : null;
  if (!ta) return;
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight, 168)}px`;
}

async function sendMessage(prefilled) {
  const data = ui.data;
  if (!data || !data.configured) return;
  if (data.live.running) return;
  if (data.live.teamBusy) { toast("Wait for the Team line reply to come back first.", "warn"); return; }
  if (data.live.compacting) { toast("The conversation is being tidied up. Try again in a moment.", "warn"); return; }
  if (data.live.pendingApproval) { toast("Answer the permission request first.", "warn"); return; }
  const text = String(prefilled !== undefined ? prefilled : ui.composerText).trim();
  if (!text) return;
  if (ui.sending) return;
  ui.sending = true;
  updateSendState();
  const result = await postAction("/api/turn", { text });
  ui.sending = false;
  if (result.ok) {
    ui.composerText = "";
    if (ui.els) ui.els.textarea.value = "";
    ui.tab = "chat";
    ui.stick = true;
    if (ui.els) { updateTabs(); renderTabBody(); }
    autoSizeTextarea();
    updateSendState();
  } else {
    if (prefilled !== undefined) ui.composerText = text;
    updateSendState();
  }
}

async function stopTurn() {
  const result = await postAction("/api/abort", {});
  if (result.ok) toast("Stopping the current work…", "info");
}

async function changeMode(mode) {
  if (isBusy()) { toast("Finish the current turn before changing modes.", "warn"); return; }
  if (ui.data && ui.data.session && ui.data.session.mode === mode) return;
  const result = await postAction("/api/mode", { mode });
  if (result.ok) {
    toast(mode === "plan" ? "Switched to Plan mode — read-only." : "Switched to Build mode — approvals still apply.", "info");
    await refreshState();
  }
}

async function selectSession(id) {
  if (!ui.data || id === ui.lastSessionId) return;
  if (isBusy()) { toast("Finish the current turn before switching desks.", "warn"); return; }
  const result = await postAction("/api/session/select", { id }, { silent: true });
  if (!result.ok) { toast(result.error, "error"); return; }
  await refreshState();
}

async function compactConversation() {
  if (isBusy()) return;
  const result = await postAction("/api/compact", {});
  if (result.ok) { toast(result.message || "Conversation compacted.", "success"); await refreshState(); }
}

async function undoLastTurn() {
  if (isBusy()) return;
  const result = await postAction("/api/undo", {});
  if (!result.ok) return;
  const undone = result.undone;
  if (!undone) { toast("Nothing to undo from the last turn.", "info"); return; }
  const changed = undone.restored.length + undone.deleted.length;
  const failed = undone.failed.length;
  toast(`Undid ${changed} file change${changed === 1 ? "" : "s"}${failed ? ` (${failed} could not be restored)` : ""}.`, failed ? "warn" : "success");
  await refreshState();
}

// ------------------------------------------------------------------ approvals & errors

function updateApproval() {
  const data = ui.data;
  const host = ui.els ? ui.els.approvalHost : null;
  if (!data || !host) return;
  const pending = data.live.pendingApproval;
  if (!pending) { host.hidden = true; host.replaceChildren(); return; }
  const req = pending.request || {};
  host.hidden = false;

  const card = el("div", { class: `approval-card${req.kind === "mode" ? " mode" : ""}` },
    el("div", { class: "approval-head" },
      el("span", { class: "approval-icon" }, icon("alert", 17)),
      el("div", { class: "approval-title" },
        el("span", { class: "approval-kicker", text: req.kind === "mode" ? "Mode switch" : "Permission needed" }),
        el("strong", { text: req.title || "Allow this action?" }))),
    req.question ? el("p", { class: "approval-question", text: req.question }) : null);
  if (req.preview) card.append(el("pre", { class: "approval-preview" }, el("code", { text: req.preview })));

  const decide = (decision) => void answerApproval(pending.id, decision);
  const buttons = el("div", { class: "approval-actions" },
    el("button", { class: "btn primary small", type: "button", disabled: ui.approvalBusy, onClick: () => decide("allow") }, icon("check", 15), el("span", { text: "Allow once" })),
    req.kind === "tool" ? el("button", { class: "btn soft small", type: "button", disabled: ui.approvalBusy, onClick: () => decide("always") }, el("span", { text: "Always allow this tool" })) : null,
    el("button", { class: "btn ghost small", type: "button", disabled: ui.approvalBusy, onClick: () => decide("deny") }, icon("x", 14), el("span", { text: "Deny" })));
  card.append(buttons);
  host.replaceChildren(card);
}

async function answerApproval(id, decision) {
  if (ui.approvalBusy) return;
  ui.approvalBusy = true;
  updateApproval();
  const result = await postAction("/api/approval", { id, decision });
  ui.approvalBusy = false;
  if (result.ok) {
    const label = decision === "deny" ? "Denied — the agent will work around it." : decision === "always" ? "Approved for this tool, always." : "Approved once.";
    toast(label, decision === "deny" ? "warn" : "success");
  }
  await refreshState();
}

function updateErrorBanner() {
  const data = ui.data;
  const host = ui.els ? ui.els.errorHost : null;
  if (!data || !host) return;
  const error = data.live.error;
  if (!error || ui.dismissedError === error) { host.hidden = true; host.replaceChildren(); return; }
  host.hidden = false;
  host.replaceChildren(
    el("span", { class: "error-icon" }, icon("alert", 16)),
    el("div", { class: "error-copy" }, el("strong", { text: "That turn hit a snag" }), el("p", { text: error })),
    el("button", { class: "icon-btn tiny", type: "button", "aria-label": "Dismiss error", onClick: () => { ui.dismissedError = error; updateErrorBanner(); } }, icon("x", 14)));
}

// ------------------------------------------------------------------ floor & roster

function updateFloors() {
  const data = ui.data;
  const els = ui.els;
  if (!data || !els || !ui.office) return;
  const list = orderedSessions();
  const identities = ui.team.identities;
  const currentId = data.session ? data.session.id : null;
  const agents = list.slice(0, 8).map((session, index) => {
    const identity = identityFor(session.id);
    const active = session.id === currentId;
    const status = active ? agentState(data).key : "idle";
    return {
      id: session.id, name: identity.name, accent: identity.accent, avatar: identity.avatar,
      status: active ? (status === "awaiting" ? "awaiting" : status === "working" ? "working" : "idle") : "idle",
      selected: active, index,
    };
  });
  ui.office.setAgents(agents, currentId);

  els.floorLabels.replaceChildren(...agents.map((agent, index) => {
    const pos = seatPercent(index);
    const state = agent.selected ? agentState(data) : { key: "idle", label: "At their desk", dot: "gray" };
    const tag = el("button", {
      class: `floor-tag${agent.selected ? " selected" : ""} ${state.key}`, type: "button",
      style: { left: pos.left, top: pos.top }, title: `${agent.name} · ${state.label}`, "aria-label": `${agent.name}, ${state.label}. Open conversation.`,
      disabled: isBusy() && !agent.selected,
      onClick: (event) => { event.stopPropagation(); if (!agent.selected) void selectSession(agent.id); },
    },
      el("span", { class: `tag-dot ${state.dot}`, "aria-hidden": "true" }),
      el("span", { class: "tag-name", text: agent.name }));
    return tag;
  }));

  const identity = currentIdentity();
  const status = agentState(data);
  const hidden = list.length > 8;
  els.floorHint.textContent = hidden
    ? `Showing 8 of ${list.length} teammates on the floor — the rest are in the roster below.`
    : "Click a teammate or their desk to switch conversations.";

  if (status.key === "working") {
    els.floorBubble.hidden = false;
    els.floorBubble.className = "floor-bubble working";
    els.floorBubble.replaceChildren(el("span", { class: "bubble-dots", "aria-hidden": "true" }, el("i"), el("i"), el("i")), el("span", { text: `${identity.name} is on it…` }));
  } else if (status.key === "awaiting") {
    els.floorBubble.hidden = false;
    els.floorBubble.className = "floor-bubble awaiting";
    els.floorBubble.replaceChildren(icon("alert", 14), el("span", { text: `${identity.name} needs your OK` }));
  } else {
    els.floorBubble.hidden = true;
    els.floorBubble.replaceChildren();
  }
}

function updateRoster() {
  const data = ui.data;
  const els = ui.els;
  if (!data || !els) return;
  const list = orderedSessions();
  const currentId = data.session ? data.session.id : null;
  const busy = isBusy() || ui.onboarding;
  const session = data.session;

  els.rosterTitle.replaceChildren(
    el("span", { class: "roster-kicker", text: "The team" }),
    el("span", { class: "roster-count", text: `${list.length} on the floor` }));
  els.addButton.disabled = busy;

  const cards = list.map((s, index) => {
    const identity = identityFor(s.id);
    const preset = rolePreset(identity.roleId);
    const active = s.id === currentId;
    const state = active ? agentState(data)
      : { key: "idle", label: s.messageCount > 0 ? "At their desk" : "Ready to help", dot: "gray" };
    const meta = active && session
      ? `${compactNumber(session.usage.totalTokens)} tokens · ${formatNumber(session.messageCount)} msg`
      : `${relativeTime(s.updatedAt)} · ${preset.label}`;
    return el("button", {
      class: `agent-card${active ? " active" : ""}`, type: "button", disabled: busy && !active,
      title: active ? `${identity.name} — conversation open` : `Switch to ${identity.name}`,
      style: { "--accent": identity.accent }, onClick: () => { if (!active) void selectSession(s.id); },
    },
      el("span", { class: "card-number", text: String(index + 1).padStart(2, "0") }),
      portrait(identity, 44, "card-avatar"),
      el("span", { class: "card-main" },
        el("span", { class: "card-name-line" }, el("strong", { class: "card-name", text: identity.name }), el("span", { class: `card-dot ${state.dot}`, title: state.label, "aria-hidden": "true" })),
        el("span", { class: "card-role", text: preset.label }),
        el("span", { class: "card-meta", text: meta }),
        el("span", { class: "card-status", text: state.label })));
  });
  const addCard = el("button", { class: "agent-card add-card", type: "button", disabled: busy, onClick: () => openHireModal(), title: "Hire a new teammate" },
    el("span", { class: "add-plus" }, icon("plus", 20)),
    el("span", { class: "card-main" },
      el("strong", { class: "card-name", text: "Hire a teammate" }),
      el("span", { class: "card-meta", text: "A fresh desk, backed by a new real session" })));
  els.roster.replaceChildren(...cards, addCard);
}

// ------------------------------------------------------------------ model picker

async function toggleModels() {
  if (ui.modelsOpen) { closeModelPopover(); return; }
  ui.modelsOpen = true;
  ui.modelFilter = "";
  ui.showOffline = false;
  updateModelPopover();
  if (!ui.models && !ui.modelsLoading) await loadModels();
}

async function loadModels() {
  ui.modelsLoading = true;
  ui.modelsError = null;
  updateModelPopover();
  try {
    const response = await fetch("/api/models", { headers: { accept: "application/json" } });
    if (response.status === 401) { showExpired(); return; }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (!response.ok || !payload || payload.ok !== true) throw new Error((payload && payload.error) || `The server answered ${response.status}.`);
    ui.models = Array.isArray(payload.models) ? payload.models : [];
  } catch (error) {
    ui.modelsError = error instanceof Error ? error.message : String(error);
  } finally {
    ui.modelsLoading = false;
    updateModelPopover();
  }
}

function updateModelPopover() {
  const pop = ui.els ? ui.els.popover : null;
  if (!pop) return;
  pop.hidden = !ui.modelsOpen;
  if (!ui.modelsOpen) { pop.replaceChildren(); return; }
  pop.replaceChildren();
  const currentModel = ui.data && ui.data.session ? ui.data.session.model : "";
  const currentId = ui.data && ui.data.session ? ui.data.session.id : "";
  const assignedModel = currentId ? assignmentFor(currentId) : null;

  const refresh = el("button", {
    class: "icon-btn tiny", type: "button", title: "Ask the gateway for models again", "aria-label": "Refresh model list",
    disabled: ui.modelsLoading, onClick: () => void loadModels(),
  }, icon("rotate", 13));
  pop.append(el("div", { class: "popover-head" },
    el("div", {}, el("strong", { text: "Model for this desk" }), el("span", {
      text: assignedModel
        ? `Team line open on ${assignedModel}. A router like auto would lock it again.`
        : "Pick one specific model to open this desk on the Team line. Routers like auto or fusion keep it locked.",
    })),
    el("div", { class: "popover-head-actions" }, refresh,
      el("button", { class: "icon-btn tiny", type: "button", "aria-label": "Close model picker", onClick: closeModelPopover }, icon("x", 14)))));

  if (ui.modelsLoading && !ui.models) {
    pop.append(el("div", { class: "popover-state" }, el("span", { class: "mini-spinner", "aria-hidden": "true" }), el("span", { text: "Asking the gateway for models…" })));
  } else if (ui.modelsError) {
    pop.append(el("div", { class: "popover-state error" },
      el("p", { text: ui.modelsError }),
      el("button", { class: "btn soft small", type: "button", onClick: () => void loadModels() }, icon("rotate", 14), el("span", { text: "Try again" }))));
  } else if (ui.models && ui.models.length === 0) {
    pop.append(el("div", { class: "popover-state" }, el("p", { text: "The gateway did not list any models. You can still type one below." })));
  } else if (ui.models) {
    const offlineCount = ui.models.filter((model) => !model.ready).length;
    if (ui.models.length > 12) {
      const filter = el("input", {
        class: "field-input small model-filter", type: "search", placeholder: `Filter ${ui.models.length} models…`,
        value: ui.modelFilter, "aria-label": "Filter models", spellcheck: "false", autocomplete: "off",
      });
      filter.addEventListener("input", () => {
        ui.modelFilter = filter.value;
        renderModelList(listHost);
      });
      pop.append(filter);
    }
    // Keep this control above the list: with hundreds of models, a toggle at
    // the bottom would be impossible to find.
    if (offlineCount > 0) {
      pop.append(el("button", {
        class: `model-offline-toggle${ui.showOffline ? " open" : ""}`, type: "button",
        "aria-pressed": ui.showOffline ? "true" : "false",
        onClick: (event) => {
          event.stopPropagation();
          ui.showOffline = !ui.showOffline;
          updateModelPopover();
        },
      }, icon("chevron", 13), el("span", {
        text: ui.showOffline ? "Hide unavailable models" : `Show ${offlineCount} unavailable model${offlineCount === 1 ? "" : "s"}`,
      })));
    }
    const listHost = el("div", { class: "model-list" });
    pop.append(listHost);
    renderModelList(listHost);
  }

  const input = el("input", { class: "field-input small", type: "text", placeholder: currentModel || "auto", "aria-label": "Custom model id", spellcheck: "false", autocomplete: "off" });
  const form = el("form", { class: "custom-model-form" }, input, el("button", { class: "btn soft small", type: "submit" }, el("span", { text: "Use model" })));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (value) void chooseModel(value);
  });
  pop.append(form);
}

function renderModelList(host) {
  const currentModel = ui.data && ui.data.session ? ui.data.session.model : "";
  const busy = isBusy();
  const query = ui.modelFilter.trim().toLowerCase();
  const match = (model) =>
    !query || [model.id, model.name, model.provider].filter(Boolean).some((value) => String(value).toLowerCase().includes(query));
  const visible = (ui.models || []).filter(match);
  const ready = visible.filter((model) => model.ready);
  const offline = visible.filter((model) => !model.ready);
  const showOffline = ui.showOffline || query.length > 0;
  host.replaceChildren();

  if (visible.length === 0) {
    host.append(el("div", { class: "popover-state" }, el("p", { text: "No models match that filter." })));
    return;
  }
  if (ready.length > 0) {
    host.append(el("span", { class: "model-group", text: `Ready to use · ${ready.length}` }));
    for (const model of ready) host.append(modelOption(model, currentModel, busy));
  }
  if (offline.length > 0 && showOffline) {
    host.append(el("span", { class: "model-group muted", text: `Unavailable · ${offline.length}` }));
    for (const model of offline) host.append(modelOption(model, currentModel, busy));
  }
}

function modelOption(model, currentModel, busy) {
  const active = model.id === currentModel;
  const disabled = busy || !model.ready;
  return el("button", {
    class: `model-option${active ? " active" : ""}${model.ready ? "" : " offline"}`, type: "button", disabled,
    title: model.ready ? model.id : `${model.id} is not available yet — add a provider key in FreeLLMAPI.`,
    onClick: () => void chooseModel(model.id),
  },
    el("span", { class: "model-radio", "aria-hidden": "true" }),
    el("span", { class: "model-option-main" },
      el("span", { class: "model-id", text: model.id }),
      model.name && model.name !== model.id ? el("span", { class: "model-name", text: model.name }) : null,
      el("span", { class: "model-tags" },
        model.router ? el("span", { class: "mini-tag", text: "router" }) : null,
        el("span", { class: `mini-tag${model.ready ? " ok" : ""}`, text: model.ready ? "ready" : "unavailable" }),
        model.contextLength ? el("span", { class: "mini-tag", text: `${compactNumber(model.contextLength)} ctx` }) : null)),
    active ? icon("check", 15) : null);
}

async function chooseModel(model) {
  const result = await postAction("/api/model", { model });
  if (!result.ok) return;
  ui.modelsOpen = false;
  updateModelPopover();
  toast(
    isSpecificModelId(model)
      ? `Switched this desk to ${model} — Team line open.`
      : `Switched this desk to ${model}. Routers keep the Team line locked.`,
    "success",
  );
  await refreshState();
}

// ------------------------------------------------------------------ hiring modal

function openHireModal() {
  if (isBusy()) { toast("Finish the current turn before hiring someone new.", "warn"); return; }
  if (ui.onboarding) return;
  const usedRoles = new Set(Object.values(ui.team.identities).map((identity) => identity.roleId));
  const roleId = ROLE_ORDER.find((id) => !usedRoles.has(id)) || "custom";
  const preset = rolePreset(roleId);
  ui.hire = { roleId, name: preset.defaultName, avatar: preset.avatar, accent: preset.color, busy: false, error: null };
  renderHireModal();
}

function closeHireModal() {
  if (ui.hire && ui.hire.busy) return;
  ui.hire = null;
  const root = document.getElementById("modal-root");
  if (root) root.replaceChildren();
}

function renderHireModal() {
  const root = document.getElementById("modal-root");
  if (!root) return;
  root.replaceChildren();
  const draft = ui.hire;
  if (!draft) return;
  const preset = rolePreset(draft.roleId);
  const identity = makeIdentity(draft);
  const dialog = el("div", { class: "modal dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "hire-title" });

  const nameInput = el("input", {
    class: "field-input", type: "text", id: "hire-name", value: draft.name, maxlength: "24",
    placeholder: preset.defaultName, autocomplete: "off", spellcheck: "false", disabled: draft.busy,
  });
  nameInput.addEventListener("input", () => { if (ui.hire) ui.hire.name = cleanName(nameInput.value); });

  const roleSelect = el("select", { class: "field-input", id: "hire-role", disabled: draft.busy },
    ROLE_ORDER.map((id) => el("option", { value: id, selected: id === draft.roleId, text: `${rolePreset(id).label} — ${rolePreset(id).blurb}` })));
  roleSelect.addEventListener("change", () => {
    if (!ui.hire) return;
    const oldPreset = rolePreset(ui.hire.roleId);
    const wasDefaultName = !ui.hire.name || ui.hire.name === oldPreset.defaultName;
    const next = rolePreset(roleSelect.value);
    ui.hire.roleId = roleSelect.value;
    if (wasDefaultName) ui.hire.name = next.defaultName;
    ui.hire.avatar = next.avatar;
    ui.hire.accent = next.color;
    renderHireModal();
  });

  const avatarGrid = el("div", { class: "avatar-grid", role: "radiogroup", "aria-label": "Portrait" },
    Array.from({ length: AVATAR_COUNT }, (_, index) => {
      const candidate = { ...identity, avatar: index };
      return el("button", {
        class: `avatar-choice${index === draft.avatar ? " active" : ""}`, type: "button", role: "radio",
        "aria-checked": String(index === draft.avatar), "aria-label": `Portrait ${index + 1}`, disabled: draft.busy,
        style: { background: draft.accent }, onClick: () => { ui.hire.avatar = index; renderHireModal(); },
      }, el("img", { src: portraitUrl(candidate), alt: "", width: 36, height: 36, draggable: "false" }));
    }));

  const swatches = el("div", { class: "swatch-row", role: "radiogroup", "aria-label": "Accent colour" },
    ACCENT_SWATCHES.map((color) =>
      el("button", {
        class: `swatch${color === draft.accent ? " active" : ""}`, type: "button", role: "radio",
        "aria-checked": String(color === draft.accent), "aria-label": `Accent colour ${color}`, disabled: draft.busy,
        style: { background: color }, onClick: () => { ui.hire.accent = color; renderHireModal(); },
      })));

  const preview = el("div", { class: "hire-preview", style: { "--accent": draft.accent } },
    portrait(identity, 54),
    el("div", {},
      el("strong", { text: identity.name || "New teammate" }),
      el("span", { text: `${preset.label} · Dressed in ${draft.accent}` }),
      el("p", { text: preset.blurb })));

  const form = el("form", { class: "hire-form" },
    el("div", { class: "modal-head" },
      el("div", {},
        el("span", { class: "modal-kicker", text: "New desk" }),
        el("h2", { id: "hire-title", text: "Hire a teammate" })),
      el("button", { class: "icon-btn", type: "button", "aria-label": "Close", disabled: draft.busy, onClick: closeHireModal }, icon("x", 18))),
    preview,
    el("div", { class: "form-grid" },
      el("label", { class: "field" }, el("span", { class: "field-label", text: "Name" }), nameInput),
      el("label", { class: "field" }, el("span", { class: "field-label", text: "Role" }), roleSelect)),
    el("div", { class: "field" }, el("span", { class: "field-label", text: "Pick a face" }), avatarGrid),
    el("div", { class: "field" }, el("span", { class: "field-label", text: "Accent colour" }), swatches),
    el("p", { class: "hire-note", text: "This creates a real Harness session in the current workspace. They get their own desk, conversation and memory." }),
    draft.error ? el("p", { class: "form-error", text: draft.error }) : null,
    el("div", { class: "modal-actions" },
      el("button", { class: "btn ghost", type: "button", disabled: draft.busy, onClick: closeHireModal }, el("span", { text: "Cancel" })),
      el("button", { class: "btn primary", type: "submit", disabled: draft.busy }, icon("plus", 16), el("span", { text: draft.busy ? "Hiring…" : "Hire teammate" }))));

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!ui.hire || ui.hire.busy) return;
    ui.hire.name = cleanName(nameInput.value);
    if (!ui.hire.name) { ui.hire.error = "Give your teammate a name first."; renderHireModal(); return; }
    void hireTeammate();
  });

  dialog.append(form);
  const overlay = el("div", { class: "modal-overlay", onMousedown: (event) => { if (event.target === event.currentTarget) closeHireModal(); } }, dialog);
  root.append(overlay);
  setTimeout(() => { if (ui.hire && !ui.hire.busy) nameInput.focus(); }, 0);
}

async function hireTeammate() {
  const draft = ui.hire;
  if (!draft || draft.busy) return;
  draft.busy = true;
  draft.error = null;
  renderHireModal();
  const mode = ui.data && ui.data.session ? ui.data.session.mode : "build";
  const created = await postAction("/api/session/new", { mode }, { silent: true });
  if (!created.ok || !created.sessionId) {
    draft.busy = false;
    draft.error = created.error || "The new session could not be created.";
    renderHireModal();
    return;
  }
  const identity = makeIdentity(draft);
  ui.team.identities[created.sessionId] = identity;
  if (!ui.team.order.includes(created.sessionId)) ui.team.order.push(created.sessionId);
  ui.team.seeded = true;
  saveTeamStore(ui.team);
  ui.hire = null;
  const root = document.getElementById("modal-root");
  if (root) root.replaceChildren();
  toast(`${identity.name} joined the floor.`, "success");
  await refreshState();
  // Names feed the backend Team line prompts and lookups.
  await syncTeamNow();
  // The runtime already switched to the new session; make sure we land on it.
  if (ui.data && ui.data.session && ui.data.session.id !== created.sessionId) {
    const selected = await postAction("/api/session/select", { id: created.sessionId }, { silent: true });
    if (selected.ok) await refreshState();
  }
  ui.tab = "chat";
  updateTabs();
  renderTabBody();
  updateComposer();
  focusComposer();
}

// ------------------------------------------------------------------ team line

function openAssignModal(sessionId) {
  if (!ui.data || !ui.data.configured) return;
  if (isBusy()) { toast("Finish the current work before changing the Team line.", "warn"); return; }
  if (!orderedSessions().some((session) => session.id === sessionId)) return;
  ui.assign = { sessionId, filter: "", showOffline: false, busy: false, error: null };
  renderAssignModal();
  if (!ui.models && !ui.modelsLoading) {
    void loadModels().then(() => { if (ui.assign) renderAssignModal(); });
  }
}

function closeAssignModal() {
  if (ui.assign && ui.assign.busy) return;
  ui.assign = null;
  const root = document.getElementById("modal-root");
  if (root) root.replaceChildren();
}

function renderAssignModal() {
  const root = document.getElementById("modal-root");
  const draft = ui.assign;
  if (!root || !draft || !ui.data) return;
  root.replaceChildren();

  const identity = identityFor(draft.sessionId);
  const preset = rolePreset(identity.roleId);
  const assigned = assignmentFor(draft.sessionId);
  const dialog = el("div", { class: "modal dialog assign-dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "assign-title" });
  const body = el("div", { class: "hire-form" });

  body.append(el("div", { class: "modal-head" },
    el("div", {},
      el("span", { class: "modal-kicker", text: "Team line" }),
      el("h2", { id: "assign-title", text: "Assign a specific model" })),
    el("button", { class: "icon-btn", type: "button", "aria-label": "Close", disabled: draft.busy, onClick: closeAssignModal }, icon("x", 18))));

  body.append(el("div", { class: "hire-preview", style: { "--accent": identity.accent } },
    portrait(identity, 48, "assign-preview-avatar"),
    el("div", {},
      el("strong", { text: identity.name }),
      el("span", { text: `${preset.label} · ${assigned ? `Team line open on ${assigned}` : "Team line locked"}` }),
      el("p", { text: assigned
        ? "Choose a different specific model, or clear the assignment to lock this desk again."
        : "Pick one concrete model to open this desk on the Team line." }))));

  body.append(el("p", { class: "team-line-note", text: "The Team line only works with a specific model. Routers like auto, auto:coding and fusion are shown but cannot be assigned. The desk will also switch to the model you assign." }));

  const listHost = el("div", { class: "model-list assign-list" });
  const renderList = () => {
    listHost.replaceChildren();
    const models = Array.isArray(ui.models) ? ui.models : [];
    const query = draft.filter.trim().toLowerCase();
    const match = (model) =>
      !query || [model.id, model.name, model.provider].filter(Boolean).some((value) => String(value).toLowerCase().includes(query));
    const visible = models.filter(match);
    const ready = visible.filter((model) => model.ready);
    const offline = visible.filter((model) => !model.ready);
    const showOffline = draft.showOffline || query.length > 0;
    if (visible.length === 0) {
      listHost.append(el("div", { class: "popover-state" }, el("p", { text: "No models match that filter." })));
      return;
    }
    if (ready.length > 0) {
      listHost.append(el("span", { class: "model-group", text: `Ready to use · ${ready.length}` }));
      for (const model of ready) listHost.append(assignOption(model, assigned, draft, false));
    }
    if (offline.length > 0 && showOffline) {
      listHost.append(el("span", { class: "model-group muted", text: `Unavailable · ${offline.length}` }));
      for (const model of offline) listHost.append(assignOption(model, assigned, draft, true));
    }
  };

  if (ui.modelsLoading && !ui.models) {
    body.append(el("div", { class: "popover-state" }, el("span", { class: "mini-spinner", "aria-hidden": "true" }), el("span", { text: "Asking the gateway for models…" })));
  } else if (ui.modelsError) {
    body.append(el("div", { class: "popover-state error" },
      el("p", { text: ui.modelsError }),
      el("button", { class: "btn soft small", type: "button", onClick: () => void loadModels().then(() => { if (ui.assign) renderAssignModal(); }) }, icon("rotate", 14), el("span", { text: "Try again" }))));
  } else if (ui.models) {
    const offlineCount = ui.models.filter((model) => !model.ready).length;
    if (ui.models.length > 12) {
      const filter = el("input", {
        class: "field-input small model-filter", type: "search", placeholder: `Filter ${ui.models.length} models…`,
        value: draft.filter, "aria-label": "Filter models", spellcheck: "false", autocomplete: "off",
      });
      filter.addEventListener("input", () => {
        draft.filter = filter.value;
        renderList();
      });
      body.append(filter);
    }
    if (offlineCount > 0) {
      body.append(el("button", {
        class: `model-offline-toggle${draft.showOffline ? " open" : ""}`, type: "button",
        "aria-pressed": draft.showOffline ? "true" : "false",
        onClick: (event) => {
          event.stopPropagation();
          draft.showOffline = !draft.showOffline;
          renderAssignModal();
        },
      }, icon("chevron", 13), el("span", {
        text: draft.showOffline ? "Hide unavailable models" : `Show ${offlineCount} unavailable model${offlineCount === 1 ? "" : "s"}`,
      })));
    }
    body.append(listHost);
    renderList();
  }

  const customInput = el("input", {
    class: "field-input small", type: "text", placeholder: "or type a model id", "aria-label": "Custom model id",
    spellcheck: "false", autocomplete: "off", disabled: draft.busy,
  });
  const customForm = el("form", { class: "custom-model-form" },
    customInput,
    el("button", { class: "btn soft small", type: "submit", disabled: draft.busy }, el("span", { text: "Assign model" })));
  customForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = customInput.value.trim();
    if (!value) { draft.error = "Type a model id first."; renderAssignModal(); return; }
    if (!isSpecificModelId(value)) {
      draft.error = "Routers like auto, auto:coding and fusion cannot be assigned for the Team line. Choose one specific model instead.";
      renderAssignModal();
      return;
    }
    void assignModelTo(draft.sessionId, value);
  });
  body.append(customForm);

  if (draft.error) body.append(el("p", { class: "form-error", text: draft.error }));

  body.append(el("div", { class: "modal-actions" },
    assigned ? el("button", { class: "btn ghost small", type: "button", disabled: draft.busy, onClick: () => void assignModelTo(draft.sessionId, "") }, icon("x", 13), el("span", { text: "Clear assignment" })) : null,
    el("button", { class: "btn soft", type: "button", disabled: draft.busy, onClick: closeAssignModal }, el("span", { text: draft.busy ? "Saving…" : "Close" }))));

  dialog.append(body);
  const overlay = el("div", { class: "modal-overlay", onMousedown: (event) => { if (event.target === event.currentTarget) closeAssignModal(); } }, dialog);
  root.append(overlay);
}

function assignOption(model, assigned, draft, offline) {
  const active = model.id === assigned;
  const router = Boolean(model.router) || !isSpecificModelId(model.id);
  const disabled = draft.busy || !model.ready || router;
  return el("button", {
    class: `model-option${active ? " active" : ""}${model.ready ? "" : " offline"}${router ? " router" : ""}`,
    type: "button", disabled,
    title: router
      ? "Routers fan out to other models and cannot be assigned for the Team line."
      : model.ready ? `Assign ${model.id} to this desk` : `${model.id} is not available yet — add a provider key in FreeLLMAPI.`,
    onClick: () => void assignModelTo(draft.sessionId, model.id),
  },
    el("span", { class: "model-radio", "aria-hidden": "true" }),
    el("span", { class: "model-option-main" },
      el("span", { class: "model-id", text: model.id }),
      model.name && model.name !== model.id ? el("span", { class: "model-name", text: model.name }) : null,
      el("span", { class: "model-tags" },
        router ? el("span", { class: "mini-tag warn", text: "router · not assignable" }) : null,
        el("span", { class: `mini-tag${model.ready ? " ok" : ""}`, text: model.ready ? "ready" : "unavailable" }),
        model.contextLength ? el("span", { class: "mini-tag", text: `${compactNumber(model.contextLength)} ctx` }) : null)),
    active ? icon("check", 15) : null);
}

async function assignModelTo(sessionId, model) {
  const draft = ui.assign;
  if (!draft || draft.busy) return;
  if (model && !isSpecificModelId(model)) {
    draft.error = "Routers like auto, auto:coding and fusion cannot be assigned for the Team line. Choose one specific model instead.";
    renderAssignModal();
    return;
  }
  draft.busy = true;
  draft.error = null;
  renderAssignModal();
  const result = await postAction("/api/team/assign", { sessionId, model }, { silent: true });
  if (!result.ok) {
    if (ui.assign === draft) {
      draft.busy = false;
      draft.error = result.error || "Could not save that assignment.";
      renderAssignModal();
    }
    return;
  }
  const name = identityFor(sessionId).name;
  if (ui.assign === draft) {
    ui.assign = null;
    const root = document.getElementById("modal-root");
    if (root) root.replaceChildren();
    toast(model ? `${name}'s desk is on ${model} — Team line open.` : `${name}'s Team line is locked again.`, "success");
  }
  await refreshState();
}

async function clearTeamAssignment(sessionId) {
  if (isBusy()) { toast("Finish the current work before changing the Team line.", "warn"); return; }
  const result = await postAction("/api/team/assign", { sessionId, model: "" });
  if (!result.ok) return;
  toast(`${identityFor(sessionId).name}'s Team line is locked again.`, "success");
  await refreshState();
}

function openMessageModal(toId) {
  if (!ui.data || !ui.data.configured) return;
  if (isBusy()) { toast("Finish the current work before using the Team line.", "warn"); return; }
  const fromId = ui.data.session ? ui.data.session.id : null;
  if (!fromId || !toId || toId === fromId) return;
  if (!orderedSessions().some((session) => session.id === toId)) return;
  ui.message = { toId, text: "", busy: false, error: null, reply: null };
  renderMessageModal();
  void syncTeamNow();
}

function closeMessageModal() {
  ui.message = null;
  const root = document.getElementById("modal-root");
  if (root) root.replaceChildren();
}

function teamPersonCard(identity, label, model) {
  const preset = rolePreset(identity.roleId);
  return el("div", { class: `team-person${model ? " open" : ""}` },
    portrait(identity, 34),
    el("div", { class: "team-person-main" },
      el("span", { class: "team-person-kicker", text: label }),
      el("strong", { text: identity.name }),
      el("span", { class: "team-person-role", text: preset.label }),
      el("span", { class: "team-person-model", text: model || "Team line locked" })));
}

function renderMessageModal() {
  const root = document.getElementById("modal-root");
  const draft = ui.message;
  const data = ui.data;
  if (!root || !draft || !data || !data.session) return;
  root.replaceChildren();

  const fromSession = data.session;
  const fromIdentity = currentIdentity();
  const toIdentity = identityFor(draft.toId);
  const fromModel = assignmentFor(fromSession.id);
  const toModel = assignmentFor(draft.toId);
  const fromLocked = !fromModel;
  const toLocked = !toModel;
  const missing = fromLocked || toLocked;

  const dialog = el("div", { class: "modal dialog message-dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "message-title" });
  const body = el("div", { class: "hire-form" });

  body.append(el("div", { class: "modal-head" },
    el("div", {},
      el("span", { class: "modal-kicker", text: "Team line" }),
      el("h2", { id: "message-title", text: `Message ${toIdentity.name}` })),
    el("button", { class: "icon-btn", type: "button", "aria-label": "Close", onClick: closeMessageModal }, icon("x", 18))));

  body.append(el("div", { class: "team-people" },
    teamPersonCard(fromIdentity, "From this desk", fromModel),
    el("span", { class: "team-people-arrow", "aria-hidden": "true" }, icon("arrowUpRight", 16)),
    teamPersonCard(toIdentity, "To teammate", toModel)));

  if (missing) {
    const assignFrom = () => { ui.message = null; openAssignModal(fromSession.id); };
    const assignTo = () => { ui.message = null; openAssignModal(draft.toId); };
    const buttons = [];
    if (fromLocked) buttons.push(el("button", { class: "btn primary small", type: "button", onClick: assignFrom }, icon("key", 14), el("span", { text: `Assign a model to ${fromIdentity.name}` })));
    if (toLocked) buttons.push(el("button", { class: `btn ${fromLocked ? "soft" : "primary"} small`, type: "button", onClick: assignTo }, icon("key", 14), el("span", { text: `Assign a model to ${toIdentity.name}` })));
    body.append(el("div", { class: "team-gate" },
      el("strong", { text: "The Team line needs specific models on both desks" }),
      el("p", { text: fromLocked && toLocked
        ? `Assign one specific model to ${fromIdentity.name} and one to ${toIdentity.name} first. Routers like auto or fusion do not count.`
        : fromLocked
          ? `${fromIdentity.name}'s desk has no specific model assigned yet. Routers like auto or fusion do not count.`
          : `${toIdentity.name}'s desk has no specific model assigned yet. Routers like auto or fusion do not count.` }),
      el("div", { class: "team-gate-actions" }, buttons)));
    body.append(el("div", { class: "modal-actions" },
      el("button", { class: "btn soft", type: "button", onClick: closeMessageModal }, el("span", { text: "Close" }))));
  } else {
    const textarea = el("textarea", {
      class: "field-input team-message-input", rows: 4, maxlength: "4000",
      placeholder: `Ask ${toIdentity.name} something, or share context they can read…`,
      value: draft.text, disabled: draft.busy, spellcheck: "false",
      "aria-label": `Message for ${toIdentity.name}`,
    });
    const sendBtn = el("button", {
      class: "btn primary", type: "submit",
      disabled: draft.busy || draft.text.trim().length === 0,
    }, icon("send", 15), el("span", { text: draft.busy ? "Waiting for reply…" : "Send over Team line" }));
    textarea.addEventListener("input", () => {
      if (ui.message !== draft) return;
      draft.text = textarea.value;
      sendBtn.disabled = draft.busy || draft.text.trim().length === 0;
    });

    body.append(el("label", { class: "field" },
      el("span", { class: "field-label", text: "Your message" }),
      textarea));
    body.append(el("p", { class: "team-line-note", text: `${toIdentity.name}'s model (${toModel}) will be consulted read-only on its own session. It can use read, glob and grep, cannot edit files, and its reply comes back here.` }));

    if (draft.reply) {
      body.append(el("div", { class: "team-reply-card" },
        el("div", { class: "team-reply-head" },
          icon("chat", 15),
          el("strong", { text: `Reply from ${toIdentity.name}` }),
          el("span", { text: toModel || "" })),
        el("p", { class: "team-reply-text", text: draft.reply })));
    }
    if (draft.busy) {
      body.append(el("div", { class: "team-wait" },
        el("span", { class: "mini-spinner", "aria-hidden": "true" }),
        el("span", { text: `${toIdentity.name}'s model (${toModel}) is reading the project…` })));
    }
    if (draft.error) body.append(el("p", { class: "form-error", text: draft.error }));

    const form = el("form", { class: "team-message-form" },
      el("div", { class: "modal-actions" },
        el("button", { class: "btn ghost", type: "button", onClick: closeMessageModal }, el("span", { text: draft.reply ? "Done" : "Close" })),
        sendBtn));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void sendTeamLineMessage();
    });
    body.append(form);
  }

  dialog.append(body);
  const overlay = el("div", { class: "modal-overlay", onMousedown: (event) => { if (event.target === event.currentTarget) closeMessageModal(); } }, dialog);
  root.append(overlay);
  if (!missing) {
    const input = dialog.querySelector("textarea");
    if (input && !draft.busy) setTimeout(() => { if (ui.message === draft) input.focus(); }, 0);
  }
}

async function sendTeamLineMessage() {
  const draft = ui.message;
  if (!draft || draft.busy) return;
  const text = draft.text.trim();
  if (!text) { draft.error = "Write a message first."; renderMessageModal(); return; }
  draft.busy = true;
  draft.error = null;
  draft.reply = null;
  renderMessageModal();
  const result = await postAction("/api/team/message", { to: draft.toId, message: text }, { silent: true });
  if (!result.ok) {
    const message = result.error || "The Team line could not deliver that message.";
    if (ui.message === draft) {
      draft.busy = false;
      draft.error = message;
      renderMessageModal();
    } else {
      toast(message, "error");
    }
    return;
  }
  if (ui.message === draft) {
    draft.busy = false;
    draft.text = "";
    draft.error = null;
    draft.reply = result.reply;
    renderMessageModal();
  }
  toast(`${result.to} replied over the Team line.`, "success");
  await refreshState();
}

// ------------------------------------------------------------------ setup & fatal views

function renderSetup(data) {
  if (app.dataset.screen === "setup" && ui.setup) return;
  app.className = "setup-app";
  app.dataset.screen = "setup";
  app.replaceChildren();

  const defaultBase = "http://127.0.0.1:31415/v1";
  const field = (labelText, name, type, value, placeholder) => {
    const input = el("input", { class: "field-input", type, name, value, placeholder, autocomplete: name === "apiKey" ? "off" : "on", spellcheck: "false" });
    return { input, label: el("label", { class: "field" }, el("span", { class: "field-label", text: labelText }), input) };
  };
  const baseField = field("Gateway base URL", "baseUrl", "text", defaultBase, defaultBase);
  const keyField = field("API key", "apiKey", "password", "", "Paste the key from your gateway");
  const modelField = field("Default model", "model", "text", "auto", "auto, auto:coding, or a model id");
  const submit = el("button", { class: "btn primary wide", type: "submit" }, icon("key", 16), el("span", { text: "Save and open the office" }));
  const errorLine = el("p", { class: "form-error", hidden: true });
  const form = el("form", { class: "setup-form" }, baseField.label, keyField.label, modelField.label, submit, errorLine);

  let baseTouched = false;
  baseField.input.addEventListener("input", () => { baseTouched = true; });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorLine.hidden = true;
    submit.disabled = true;
    submit.lastElementChild.textContent = "Saving…";
    const result = await postAction("/api/setup", { baseUrl: baseField.input.value, apiKey: keyField.input.value, model: modelField.input.value }, { silent: true });
    if (result.ok) {
      await refreshState();
    } else {
      errorLine.textContent = result.error || "Those details could not be saved.";
      errorLine.hidden = false;
      submit.disabled = false;
      submit.lastElementChild.textContent = "Save and open the office";
    }
  });

  // Local FreeLLMAPI detection: the server probes the desktop app's port and
  // can read the unified key it already saved, so connecting is one click.
  const found = el("div", { class: "setup-found", hidden: true });
  const detect = { busy: false, detection: null, error: null };
  const onSetup = () => app.dataset.screen === "setup";

  async function checkLocal() {
    if (detect.busy) return;
    detect.busy = true;
    detect.error = null;
    renderFound();
    try {
      const response = await fetch("/api/detect-gateway", { headers: { accept: "application/json" } });
      let payload = null;
      try { payload = await response.json(); } catch { payload = null; }
      if (!response.ok || !payload || payload.ok !== true) {
        throw new Error((payload && payload.error) || `The server answered ${response.status}.`);
      }
      detect.detection = payload.detection || null;
      if (detect.detection && detect.detection.found && detect.detection.baseUrl && !baseTouched) {
        baseField.input.value = detect.detection.baseUrl;
      }
    } catch (error) {
      detect.error = error instanceof Error ? error.message : String(error);
    } finally {
      detect.busy = false;
      if (onSetup()) renderFound();
    }
  }

  async function connectLocal() {
    if (detect.busy) return;
    detect.busy = true;
    errorLine.hidden = true;
    renderFound();
    const result = await postAction("/api/connect-local", {}, { silent: true });
    detect.busy = false;
    if (result.ok) {
      await refreshState();
      return;
    }
    errorLine.textContent = result.error || "Could not connect to FreeLLMAPI.";
    errorLine.hidden = false;
    if (onSetup()) renderFound();
  }

  function renderFound() {
    if (!found) return;
    found.hidden = false;
    found.replaceChildren();
    if (detect.busy) {
      found.className = "setup-found checking";
      found.append(el("span", { class: "mini-spinner", "aria-hidden": "true" }), el("p", { text: "Looking for FreeLLMAPI on this computer…" }));
      return;
    }
    if (detect.error) {
      found.className = "setup-found off";
      found.append(
        el("span", { class: "found-dot", "aria-hidden": "true" }),
        el("div", { class: "found-copy" }, el("strong", { text: "Could not check for FreeLLMAPI" }), el("p", { text: detect.error })),
        el("button", { class: "btn soft small", type: "button", onClick: () => void checkLocal() }, icon("rotate", 13), el("span", { text: "Check again" })),
      );
      return;
    }
    const local = detect.detection;
    if (!local || !local.found) {
      found.className = "setup-found off";
      found.append(
        el("span", { class: "found-dot", "aria-hidden": "true" }),
        el("div", { class: "found-copy" },
          el("strong", { text: "No FreeLLMAPI found yet" }),
          el("p", { text: "Open the FreeLLMAPI app on this computer, then check again — or type the address by hand below." })),
        el("button", { class: "btn soft small", type: "button", onClick: () => void checkLocal() }, icon("rotate", 13), el("span", { text: "Check again" })),
      );
      return;
    }
    found.className = "setup-found on";
    const title = local.kind === "freellmapi" ? "FreeLLMAPI is running" : "A local model gateway is running";
    const detail = local.needsKey ? "It is asking for its unified key." : "It answered without a key.";
    found.append(
      el("span", { class: "found-dot", "aria-hidden": "true" }),
      el("div", { class: "found-copy" },
        el("strong", { text: title }),
        el("p", { text: `${local.baseUrl} · ${detail}` }),
        el("p", { class: "found-note", text: local.keyAvailable
          ? "The unified key saved by the FreeLLMAPI app will be used. It stays on this computer."
          : "Paste the unified key from the FreeLLMAPI dashboard below, then save." })),
      local.keyAvailable
        ? el("button", { class: "btn primary small", type: "button", onClick: () => void connectLocal() }, icon("key", 13), el("span", { text: "Connect FreeLLMAPI" }))
        : el("button", { class: "btn soft small", type: "button", onClick: () => void checkLocal() }, icon("rotate", 13), el("span", { text: "Check again" })),
    );
  }

  const card = el("div", { class: "setup-card" },
    el("div", { class: "setup-brand" }, el("span", { class: "brand-mark", "aria-hidden": "true" }, brandMark(46)),
      el("div", { class: "brand-text" }, el("h1", { text: "Harness HQ" }), el("span", { text: "The Floor" }))),
    el("div", { class: "setup-hero" },
      el("span", { class: "setup-kicker", text: "First day at the office" }),
      el("h2", { text: "Connect your model gateway" }),
      el("p", { text: "Harness runs entirely on this computer and talks to your OpenAI-compatible gateway. Add the address, key and default model once. Your key is stored locally and never shown back to this page." })),
    data.setupError ? el("div", { class: "setup-error" }, icon("alert", 17), el("p", { text: data.setupError })) : null,
    found,
    el("div", { class: "setup-or" }, el("span", { text: "or connect by hand" })),
    form,
    el("ul", { class: "setup-points" },
      el("li", {}, icon("folder", 15), el("span", { text: "Tools are locked to your current project folder." })),
      el("li", {}, icon("check", 15), el("span", { text: "Edits and commands ask for approval in Build mode." })),
      el("li", {}, icon("office", 15), el("span", { text: "Once connected, your first teammate gets a desk and you can hire more." }))));
  app.append(card);
  ui.setup = { errorLine };
  setTimeout(() => baseField.input.focus(), 0);
  void checkLocal();
}

function teardownShell() {
  teardownOffice();
  if (ui.els) { ui.els = null; }
}

function showFatal(message) {
  teardownShell();
  app.className = "setup-app";
  app.dataset.screen = "fatal";
  app.replaceChildren(el("div", { class: "setup-card fatal-card" },
    icon("alert", 28),
    el("h1", { text: "Harness could not start" }),
    el("p", { text: message }),
    el("button", { class: "btn primary", type: "button", onClick: () => location.reload() }, el("span", { text: "Try again" }))));
}

function showExpired() {
  teardownShell();
  app.className = "setup-app";
  app.dataset.screen = "expired";
  app.replaceChildren(el("div", { class: "setup-card fatal-card" },
    icon("alert", 28),
    el("h1", { text: "This tab lost access" }),
    el("p", { text: "The server restarted or the access cookie expired. Open the link printed by the harness command in your terminal, or restart harness." }),
    el("button", { class: "btn primary", type: "button", onClick: () => location.reload() }, el("span", { text: "Reload" }))));
}
