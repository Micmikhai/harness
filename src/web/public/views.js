/* ==========================================================================
   VIEWS  (src/web/public/views.js)
   Pure-ish DOM builders for the conversation, tasks, activity and office tabs.
   All dynamic text goes through textContent / Markdown DOM nodes.
   ========================================================================== */

import { icon } from "/icons.js";
import { renderMarkdown } from "/markdown.js";
import {
  el, formatNumber, compactNumber, formatDuration, relativeTime, fullTime,
  toolIcon, toolStatusLabel, prettyJson, hostLabel,
} from "/ui.js";
import { portraitUrl, rolePreset } from "/team.js";

export function portrait(identity, size = 40, extraClass = "") {
  return el("span", { class: `portrait ${extraClass}`.trim(), style: { width: `${size}px`, height: `${size}px`, background: identity.accent } },
    el("img", { src: portraitUrl(identity), alt: "", width: size, height: size, draggable: "false" }));
}

export function buildConversation(ctx) {
  const { data, identity, ui, actions } = ctx;
  const frag = document.createDocumentFragment();
  const entries = Array.isArray(data.entries) ? data.entries : [];
  const hasLiveDraft = entries.some((entry) => entry.id === "live");

  if (entries.length === 0 && !data.live.running) {
    frag.append(emptyChat(identity, actions));
  } else {
    for (const entry of entries) {
      if (entry.kind === "user") frag.append(renderUser(entry));
      else frag.append(renderAssistant(entry, identity, ui, actions, data));
    }
    if (data.live.running && !hasLiveDraft) {
      frag.append(el("div", { class: "assistant-row live-pending" },
        portrait(identity, 30, "mini"),
        el("div", { class: "typing-bubble" }, el("i"), el("i"), el("i"), el("span", { text: "thinking" }))));
    }
  }

  for (const notice of data.live.notices || []) frag.append(renderNotice(notice));
  if (data.live.lastTurn) frag.append(renderTurnMeta(data.live.lastTurn));
  return frag;
}

function emptyChat(identity, actions) {
  const preset = rolePreset(identity.roleId);
  return el("div", { class: "chat-empty" },
    portrait(identity, 62, "hero"),
    el("h3", { text: `Hi, I'm ${identity.name}.` }),
    el("p", { class: "chat-empty-role", text: `${preset.label} · ${preset.blurb}` }),
    el("div", { class: "suggestion-list" },
      (preset.suggestions || []).map((text) =>
        el("button", { class: "suggestion", type: "button", onClick: () => actions.suggest(text) },
          el("span", { text }),
          icon("arrowUpRight", 14)))),
    el("p", { class: "chat-empty-foot", text: "Every teammate here is a real Harness session on this computer." }));
}

function renderUser(entry) {
  return el("div", { class: "msg-row user-row" },
    el("div", { class: "msg-bubble user-bubble" }, el("p", { text: entry.text })),
    el("span", { class: "msg-time", text: fullTime(entry.at) }));
}

function renderAssistant(entry, identity, ui, actions, data) {
  const live = entry.id === "live";
  const isLastLive = live && data.live.running;
  const hasBody = Boolean(entry.text || (entry.tools && entry.tools.length) || entry.reasoning);
  const body = el("div", { class: "assistant-body" });

  if (entry.reasoning) {
    body.append(el("details", { class: "reasoning", open: Boolean(isLastLive && !entry.text) },
      el("summary", {}, icon("sparkles", 14), el("span", { text: isLastLive && !entry.text ? "Thinking…" : "Thought process" })),
      el("div", { class: "reasoning-text" }, renderMarkdown(entry.reasoning))));
  }

  if (entry.tools && entry.tools.length) {
    body.append(el("div", { class: "tool-list" }, entry.tools.map((tool) => renderTool(tool, ui, actions))));
  }

  if (entry.text) {
    const textBox = el("div", { class: "msg-markdown" });
    textBox.append(renderMarkdown(entry.text));
    if (isLastLive) textBox.append(el("span", { class: "stream-cursor", "aria-hidden": "true" }));
    body.append(textBox);
  }

  if (!hasBody && isLastLive) {
    body.append(el("div", { class: "typing-bubble" }, el("i"), el("i"), el("i"), el("span", { text: "thinking" })));
  }

  return el("div", { class: `msg-row assistant-row${live ? " live" : ""}` },
    portrait(identity, 30, "mini"),
    el("div", { class: "assistant-main" },
      el("div", { class: "msg-byline" },
        el("strong", { text: identity.name }),
        el("span", { text: rolePreset(identity.roleId).label }),
        entry.at ? el("time", { text: fullTime(entry.at) }) : null),
      body));
}

function renderTool(tool, ui, actions) {
  const open = ui.openTools.has(tool.id) || tool.status === "awaiting";
  const card = el("div", { class: `tool-card status-${tool.status}${open ? " open" : ""}` });
  const head = el("button", {
    class: "tool-head", type: "button", "aria-expanded": String(open),
    onClick: () => actions.toggleTool(tool.id),
  },
    el("span", { class: "tool-icon" }, icon(toolIcon(tool.name), 15)),
    el("span", { class: "tool-title", text: tool.title || tool.name }),
    el("span", { class: `tool-status ${tool.status}`, text: toolStatusLabel(tool.status) }),
    el("span", { class: `tool-chevron${open ? " open" : ""}` }, icon("chevron", 14)));
  card.append(head);

  if (open) {
    const body = el("div", { class: "tool-body" });
    if (tool.summary) body.append(el("p", { class: "tool-summary", text: tool.summary }));
    if (tool.question) body.append(el("p", { class: "tool-question", text: tool.question }));
    if (tool.preview) body.append(codePanel("Preview", tool.preview));
    if (tool.content) body.append(codePanel("Output", tool.content));
    if (tool.arguments && tool.arguments !== "{}") body.append(codePanel("Arguments", prettyJson(tool.arguments)));
    card.append(body);
  }
  return card;
}

function codePanel(label, text) {
  return el("div", { class: "tool-panel" },
    el("div", { class: "tool-panel-label", text: label }),
    el("pre", {}, el("code", { text: String(text) })));
}

function renderNotice(notice) {
  const level = notice.level === "error" ? "error" : notice.level === "warn" ? "warn" : "info";
  return el("div", { class: `notice ${level}` }, icon(level === "info" ? "info" : "alert", 15), el("span", { text: notice.message }));
}

function renderTurnMeta(result) {
  const parts = [];
  if (result.reason === "aborted") parts.push(`Stopped after ${formatDuration(result.durationMs)}`);
  else parts.push(`Finished in ${formatDuration(result.durationMs)}`);
  if (result.steps > 0) parts.push(`${result.steps} step${result.steps === 1 ? "" : "s"}`);
  if (result.usage && result.usage.totalTokens > 0) parts.push(`${formatNumber(result.usage.totalTokens)} tokens`);
  if (result.routedVia) parts.push(`via ${result.routedVia}`);
  return el("div", { class: "turn-meta" }, icon("check", 13), el("span", { text: parts.join(" · ") }));
}

export function buildTasks(session, actions) {
  const todos = session.todos || [];
  const done = todos.filter((todo) => todo.status === "completed").length;
  const progress = todos.length ? Math.round((done / todos.length) * 100) : 0;
  const frag = document.createDocumentFragment();
  frag.append(el("div", { class: "panel-heading" },
    el("div", {},
      el("h2", { text: "Task board" }),
      el("p", { text: "The checklist the agent keeps with its todo tool." })),
    todos.length ? el("span", { class: "count-pill", text: `${done}/${todos.length} done` }) : null));
  if (todos.length) {
    frag.append(el("div", { class: "progress-track", role: "progressbar", "aria-valuenow": progress, "aria-valuemin": "0", "aria-valuemax": "100" },
      el("span", { style: { width: `${progress}%` } })));
    frag.append(el("ul", { class: "todo-list" }, todos.map((todo) =>
      el("li", { class: `todo-item ${todo.status}` },
        el("span", { class: "todo-mark" }, todo.status === "completed" ? icon("check", 13) : todo.status === "in_progress" ? icon("dot", 13) : null),
        el("span", { class: "todo-text", text: todo.content }),
        el("span", { class: "todo-state", text: todo.status === "in_progress" ? "In progress" : todo.status === "completed" ? "Done" : "Waiting" })))));
  } else {
    frag.append(el("div", { class: "panel-empty" },
      icon("tasks", 34),
      el("h3", { text: "No tasks on the board yet" }),
      el("p", { text: "When you ask for something with a few moving parts, the agent writes a checklist here so you can follow along." }),
      el("button", { class: "btn soft", type: "button", onClick: () => actions.suggest("Break the next step into a short checklist and start on the first item.") },
        icon("sparkles", 15), el("span", { text: "Ask for a plan" }))));
  }
  return frag;
}

export function buildActivity(data, identity) {
  const events = [];
  for (const entry of data.entries || []) {
    if (entry.kind === "user") {
      events.push({ at: entry.at, kind: "user", title: "You sent a message", detail: entry.text, icon: "chat" });
    } else {
      for (const tool of entry.tools || []) {
        events.push({
          at: entry.at, kind: tool.status === "error" ? "error" : "tool",
          title: tool.title || tool.name,
          detail: `${toolStatusLabel(tool.status)}${tool.summary ? ` · ${tool.summary}` : ""}`,
          icon: toolIcon(tool.name),
        });
      }
      if (entry.text) {
        events.push({
          at: entry.at, kind: "assistant", title: `${identity.name} replied`,
          detail: entry.text.replace(/[#*`>_\-]/g, "").slice(0, 140),
          icon: "sparkles",
        });
      }
    }
  }
  for (const notice of data.live.notices || []) {
    events.push({ at: notice.at, kind: notice.level === "error" ? "error" : "notice", title: "System notice", detail: notice.message, icon: "info" });
  }
  if (data.live.lastTurn) {
    events.push({
      at: Date.now(), kind: "meta", title: "Last turn summary",
      detail: `${data.live.lastTurn.steps} steps · ${formatNumber(data.live.lastTurn.usage.totalTokens)} tokens · ${formatDuration(data.live.lastTurn.durationMs)}`,
      icon: "activity",
    });
  }
  events.sort((a, b) => (b.at || 0) - (a.at || 0));

  const frag = document.createDocumentFragment();
  frag.append(el("div", { class: "panel-heading" },
    el("div", {},
      el("h2", { text: "Activity" }),
      el("p", { text: "A plain-language trail of what has happened in this session." }))));

  if (events.length === 0) {
    frag.append(el("div", { class: "panel-empty" }, icon("activity", 34),
      el("h3", { text: "A quiet desk, for now" }),
      el("p", { text: "Messages, tool runs and notices will appear here as this teammate works." })));
    return frag;
  }

  frag.append(el("ol", { class: "timeline" }, events.slice(0, 60).map((event) =>
    el("li", { class: `timeline-item ${event.kind}` },
      el("span", { class: "timeline-dot" }, icon(event.icon, 14)),
      el("div", { class: "timeline-body" },
        el("div", { class: "timeline-title", text: event.title }),
        event.detail ? el("p", { class: "timeline-detail", text: event.detail }) : null,
        el("time", { text: event.at ? relativeTime(event.at) : "just now" }))))));
  return frag;
}

export function buildOfficeTab(ctx) {
  const { data, identities, orderedSessions, actions } = ctx;
  const session = data.session;
  const info = data.configInfo;
  const usage = session ? session.usage : { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const frag = document.createDocumentFragment();

  frag.append(el("div", { class: "panel-heading" },
    el("div", {},
      el("h2", { text: "The office" }),
      el("p", { text: "A look behind the desks: workspace, connection and the people on the floor." }))));

  const facts = [
    ["Workspace", data.folderName, data.cwd],
    ["Connection", info ? hostLabel(info.baseUrl) : "Not configured", info ? `${info.model} · key ${info.apiKeyHint}` : ""],
    ["Harness version", `v${data.version}`, `Home: ${data.harnessHome}`],
    ["Context window", info ? `${compactNumber(info.contextTokens)} tokens` : "—", "Used for the context meter above"],
  ];
  frag.append(el("div", { class: "fact-grid" }, facts.map(([label, value, hint]) =>
    el("div", { class: "fact-card", title: hint || "" },
      el("span", { class: "fact-label", text: label }),
      el("strong", { text: value }),
      hint ? el("span", { class: "fact-hint", text: hint }) : null))));

  frag.append(el("div", { class: "usage-strip" },
    el("div", {}, el("span", { text: "Prompt tokens" }), el("strong", { text: formatNumber(usage.promptTokens) })),
    el("div", {}, el("span", { text: "Completion tokens" }), el("strong", { text: formatNumber(usage.completionTokens) })),
    el("div", {}, el("span", { text: "Total tokens" }), el("strong", { text: formatNumber(usage.totalTokens) })),
    el("div", {}, el("span", { text: "Messages" }), el("strong", { text: formatNumber(session ? session.messageCount : 0) }))));

  frag.append(el("div", { class: "gateway-row" },
    el("div", { class: "gateway-copy" },
      el("strong", { text: "FreeLLMAPI desktop app" }),
      el("span", { text: "Reconnect if the app started on a new port or its key changed. Keeps the model at this desk." })),
    el("button", { class: "btn soft small", type: "button", disabled: data.live.running || data.live.compacting, onClick: actions.reconnectLocal },
      icon("rotate", 13), el("span", { text: "Reconnect FreeLLMAPI" }))));

  const assignments = data.teamAssignments || {};
  const list = orderedSessions;
  const openCount = list.filter((item) => Boolean(assignments[item.id])).length;

  frag.append(el("div", { class: "team-section-head" },
    el("h3", { text: "People on the floor" }),
    el("button", { class: "btn soft small", type: "button", disabled: data.live.running || data.live.compacting || data.live.teamBusy, onClick: actions.openHire },
      icon("plus", 14), el("span", { text: "Hire teammate" }))));

  frag.append(el("div", { class: `team-line-card${openCount > 0 ? " open" : ""}` },
    el("div", { class: "team-line-head" },
      el("span", { class: "team-line-icon", "aria-hidden": "true" }, icon("chat", 16)),
      el("div", { class: "team-line-copy" },
        el("strong", { text: "Team line" }),
        el("p", { text: "Let teammates' models talk to each other. A desk joins the line only when one specific model is assigned to it — routers like auto, auto:coding or fusion do not count." })),
      el("span", { class: `line-count${openCount > 0 ? " open" : ""}`, text: `${openCount}/${list.length} ready` }))));

  frag.append(el("ul", { class: "team-list" }, list.map((item) => {
    const identity = identities[item.id];
    const active = session && item.id === session.id;
    const assigned = assignments[item.id] || null;
    const busy = data.live.running || data.live.compacting || data.live.teamBusy;
    const selectButton = el("button", { class: "team-row-btn", type: "button", disabled: busy, onClick: () => actions.selectSession(item.id) },
      portrait(identity, 32),
      el("span", { class: "team-row-main" },
        el("strong", { text: identity.name }),
        el("span", { text: `${rolePreset(identity.roleId).label} · ${relativeTime(item.updatedAt)}` })),
      active ? el("span", { class: "you-pill", text: "At this desk" }) : icon("arrowUpRight", 14));
    const badge = el("span", {
      class: `line-badge${assigned ? " open" : ""}`,
      title: assigned ? `Team line open on ${assigned}` : "Assign a specific model to open this desk on the Team line",
    }, icon(assigned ? "check" : "key", 12), el("span", { text: assigned || "Team line locked" }));
    const rowActions = el("div", { class: "team-row-actions" },
      badge,
      el("div", { class: "team-row-buttons" },
        el("button", {
          class: "btn soft small", type: "button", disabled: busy,
          title: assigned ? `Change ${identity.name}'s assigned model` : `Assign a specific model to ${identity.name}'s desk`,
          onClick: () => actions.assignModel(item.id),
        }, icon("sparkles", 13), el("span", { text: assigned ? "Change" : "Assign model" })),
        assigned ? el("button", {
          class: "btn ghost small", type: "button", disabled: busy,
          title: `Clear ${identity.name}'s assignment and lock their Team line again`,
          onClick: () => actions.clearAssignment(item.id),
        }, el("span", { text: "Clear" })) : null,
        el("button", {
          class: "btn soft small", type: "button", disabled: busy || active,
          title: active ? "Switch to another desk to message from it" : `Message ${identity.name} over the Team line`,
          onClick: () => actions.messageTeammate(item.id),
        }, icon("send", 13), el("span", { text: "Message" }))));
    return el("li", { class: `team-row${active ? " active" : ""}` }, selectButton, rowActions);
  })));

  const messages = Array.isArray(data.teamMessages) ? data.teamMessages : [];
  frag.append(el("div", { class: "team-section-head" },
    el("h3", { text: "Recent Team line calls" }),
    messages.length ? el("span", { class: "count-pill", text: String(messages.length) }) : null));
  if (messages.length === 0) {
    frag.append(el("div", { class: "panel-empty team-feed-empty" },
      icon("chat", 30),
      el("h3", { text: "No teammate has called another yet" }),
      el("p", { text: "Assign a specific model to two desks, then press Message on one of them — or ask a teammate in chat to consult someone else on the Team line." })));
  } else {
    frag.append(el("ul", { class: "team-feed" }, messages.map((msg) =>
      el("li", { class: "team-msg" },
        el("div", { class: "team-msg-head" },
          el("span", { class: "team-msg-route" },
            el("strong", { text: msg.fromName }),
            el("span", { class: "team-msg-model", text: msg.fromModel, title: msg.fromModel }),
            icon("arrowUpRight", 13),
            el("strong", { text: msg.toName }),
            el("span", { class: "team-msg-model", text: msg.toModel, title: msg.toModel })),
          el("time", { text: relativeTime(msg.at), title: fullTime(msg.at) })),
        el("p", { class: "team-msg-body", text: msg.text }),
        el("div", { class: "team-msg-reply" },
          el("span", { class: "team-msg-reply-label", text: "Reply" }),
          el("p", { text: msg.reply }))))));
  }

  frag.append(el("p", { class: "fine-print", text: `Everything runs locally on 127.0.0.1. Agent tools are locked to ${data.cwd}; changes and commands still ask for your approval in Build mode.` }));
  return frag;
}
