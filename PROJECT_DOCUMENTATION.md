# Harness HQ — Project Documentation

This document explains how Harness works from top to bottom, in plain language.
Harness is a personal coding agent that runs on your computer. You talk to it in
a pixel-art office called **Harness HQ — The Floor**, and it can read files,
write files, run commands, keep a todo list, and remember conversations.

It talks to models through **FreeLLMAPI**, an OpenAI-compatible local gateway.
FreeLLMAPI can run many providers behind one address and one key.

It also has a **Team line**: once a specific model is assigned to two desks,
one teammate's model can ask another teammate's model for help and get the
reply back, either from the Office tab or through a tool in chat.

---

## 1. What the user sees

Open a terminal in the project folder and run:

```powershell
npm start
```

That starts a small web server on `127.0.0.1` (only your computer can reach it),
prints a one-time access link, and opens your default browser.

- **First visit**: the setup screen looks for the FreeLLMAPI desktop app running
  on this computer. If it finds it, one click on **Connect FreeLLMAPI** imports
  the app's port and unified key straight into Harness. You can also type a
  gateway URL, key and model by hand.
- **After setup**: you land in the office. The left side is the isometric floor
  with a desk per teammate. The right side is the **Command Center** for the
  selected teammate (Chat, Tasks, Activity, Office tabs). The bottom bar lists
  the team.
- Every teammate in the office is a **real Harness session** with its own
  conversation, model and history stored in the local database. On first run,
  four sample teammates (Researcher, Writer, Analyst, Designer) are created and
  you come back to the Orchestrator session.
- **Team line (Office tab)**: under **People on the floor**, each desk shows
  either its assigned model or **Team line locked**. Use **Assign model** (or
  **Change**) to give a desk one specific model, **Clear** to lock it again, and
  **Message** to ask another teammate's model a question. A read-only reply
  comes back in the dialog, and recent calls appear under **Recent Team line
  calls**.
- **Team line rule**: both the sender and the recipient must have one specific
  model assigned, and that model must match the model the desk is currently
  using. Routers such as `auto`, `auto:coding` and `fusion` do not count — the
  picker shows them as disabled, and choosing a router in the normal model
  picker clears the desk's assignment. Assigning a model also switches that
  desk to it. In chat, a teammate whose desk is open can call the
  `message_teammate` tool to consult another open desk.

---

## 2. Technology stack (and what each part is for)

| Technology | Where | What it does in plain terms |
| --- | --- | --- |
| **Node.js (v24+)** with native TypeScript support | Everything | Runs the program. TypeScript adds type hints to JavaScript so mistakes are caught before running. No build step is needed. |
| **`openai` SDK** | `src/gateway/chat.ts` | Sends chat requests to FreeLLMAPI using the OpenAI-compatible protocol. |
| **`zod`** | `src/config.ts`, `src/web/runtime.ts` | Checks that config files and incoming browser data have the right shape. |
| **`diff`** | `src/tools/diff.ts`, `src/agent/undo.ts` | Produces and reverses text diffs when the agent edits files. |
| **`node:sqlite`** (built into Node) | `src/session/db.ts`, `src/session/store.ts` | Stores sessions, messages, tool runs and undo snapshots in one local database file. |
| **`node:http`** (built into Node) | `src/web/server.ts` | Serves the web office, the JSON API and the real-time event stream. |
| **Server-Sent Events (SSE)** | `src/web/server.ts`, `src/web/public/app.js` | A one-way live stream from server to browser so text appears as the model types. |
| **Vanilla JavaScript ES modules** | `src/web/public/*.js` | The browser app. No framework and no bundler; each file is a small module loaded directly. |
| **Canvas 2D** | `src/web/public/office.js` | Draws the whole isometric pixel-art office in code (desks, walls, people, decor). |
| **CSS** | `src/web/public/styles.css` | Layout, colours, responsive rules. All styling lives in this file. |
| **Local web fonts** | `src/web/public/fonts/` | Pixelify Sans and Silkscreen (both open-licensed), bundled so the page works offline. |
| **Team line storage** (`node:sqlite` tables inside the same database) | `src/session/db.ts`, `src/session/store.ts` | Remembers which specific model is assigned to each desk and keeps the recent Team line call history. |
| **Team line service + HTTP routes** (existing `node:http` server and `WebRuntime`) | `src/web/runtime.ts`, `src/web/server.ts`, `src/web/protocol.ts` | Checks the assignment rule, runs the recipient's model read-only, records the exchange and reports team status to the browser over SSE. |
| **`message_teammate` tool** (existing `zod` + agent loop) | `src/tools/message-teammate.ts`, `src/agent/loop.ts`, `src/tools/registry.ts` | Lets a model in the web office ask another teammate's model for help. It is only offered in the web runtime; the terminal agent does not get it. |
| **Team line UI** (existing vanilla JavaScript ES modules + CSS) | `src/web/public/app.js`, `src/web/public/views.js`, `src/web/public/styles.css` | Syncs teammate names, shows assignment badges, model assignment, message dialogs, the call feed and busy states. |
| **Node test runner** (`node --test`) | `test/` | Automated tests for the agent, tools, gateway, storage, CLI and web layer. |

> **New stack note:** the Team line adds no new npm packages, frameworks or
> external services. It reuses Node's built-in SQLite and HTTP server, Zod,
> the existing agent loop and the dependency-free browser app.

---

## 3. Folder map

### Top level

| Path | Responsibility |
| --- | --- |
| `src/cli.ts` | The command-line entry point. `npm start` (no arguments) opens the web office; `harness init`, `doctor`, `models`, `repl`, `--prompt` and `--help` are also handled here. |
| `src/config.ts` | Reads and validates `~/.harness/config.json` plus environment overrides. |
| `src/types.ts` | Shared data shapes such as chat messages and usage counters. |
| `scripts/mock-gateway.ts` | A fake local gateway that streams scripted replies and tool calls, used by tests and demos. |
| `scripts/smoke-gateway.ts` | Quick manual smoke test that talks to a gateway. |
| `test/` | One test file per area; `test/helpers.ts` holds shared fakes and temp folders. |

### `src/gateway/` — talking to the model server

| File | Responsibility |
| --- | --- |
| `client.ts` | Wraps the OpenAI SDK. Builds the client from config and lists available models (`/v1/models`), including FreeLLMAPI's friendly names and availability. |
| `chat.ts` | Turns Harness's internal messages into OpenAI-format requests and streams replies back, including text, reasoning and tool calls. |
| `errors.ts` | Turns HTTP/network failures into clear messages (bad key, offline, rate limit). |

### `src/session/` — memory

| File | Responsibility |
| --- | --- |
| `db.ts` | Opens the SQLite database and creates tables if they do not exist. Schema version 2 adds `team_assignments` (one assigned specific model per desk) and `team_messages` (the Team line call history). |
| `store.ts` | Saves and loads sessions, messages and tool calls; records file snapshots for undo; tracks token usage; supports compaction summaries; reads and writes team assignments and Team line messages. |

### `src/agent/` — the brain

| File | Responsibility |
| --- | --- |
| `loop.ts` | The agent loop: send messages to the model, stream back text, run requested tools, feed tool results back, repeat until done. For the web office it also adds the Team line prompt and offers `message_teammate`; in consultation mode it becomes a read-only helper with only `read`, `glob` and `grep`. |
| `events.ts` | Lists the events the loop emits (text deltas, tool start/finish, errors, turn finished) so the CLI and web UI can both listen. |
| `prompt.ts` | Builds the system prompt: who the agent is, the project folder, the rules that apply right now. |
| `context.ts` | Fits the conversation into the model's context window, trimming or summarising old parts when needed. |
| `compact.ts` | Summarises a long conversation into a shorter summary saved on the session. |
| `permissions.ts` | Decides whether an action needs the user's approval (Build mode asks; Plan mode only reads). |
| `undo.ts` | Restores files to the snapshots saved before the last turn's edits. |

### `src/tools/` — what the agent can do

Each file is one tool with a small schema so the model can call it safely:

| File | Tool |
| --- | --- |
| `read.ts` | Read a file. |
| `write.ts` | Create or overwrite a file (asks for approval in Build mode). |
| `edit.ts` | Make a targeted text replacement in a file. |
| `bash.ts` | Run a shell command in the project folder (asks for approval). |
| `glob.ts` | Find files by name pattern. |
| `grep.ts` | Search file contents. |
| `todo.ts` | Maintain the task checklist shown on the Tasks tab. |
| `switch-mode.ts` | Let the model propose switching between Plan and Build. |
| `message-teammate.ts` | Let a web-office model ask another teammate's model a question over the Team line. The tool validates the name and message, then hands off to the web runtime; it is hidden from the terminal tool list. |
| `paths.ts` | Makes sure every path stays inside the project folder. |
| `fsutil.ts`, `walk.ts`, `diff.ts`, `registry.ts`, `types.ts` | Shared file helpers, folder walking, diffing, the tool registry and shared tool types. |

### `src/ui/` — terminal interface

| File | Responsibility |
| --- | --- |
| `repl.ts` | The line-by-line terminal chat mode. |
| `render.ts`, `ansi.ts` | Pretty terminal output and colours. |
| `approval.ts`, `input.ts` | Keyboard prompts for approvals and text input. |

### `src/web/` — the web office

| File | Responsibility |
| --- | --- |
| `server.ts` | HTTP server: serves the page and static files, exposes the JSON API (including `/api/team/sync`, `/api/team/assign` and `/api/team/message`), opens the SSE stream, checks the access token, cookie, origin and Host header, and sends security headers (CSP). |
| `runtime.ts` | The bridge between the browser and one running Harness agent. Owns the current session, runs turns one at a time, pauses for approvals, builds state snapshots, and offers setup, gateway detection and one-click FreeLLMAPI connect. It also runs the Team line: validates assignments, rejects routers, delivers a message to another desk's model read-only, records it and blocks overlapping work with `teamBusy`. |
| `local-gateway.ts` | Finds the FreeLLMAPI desktop app on this computer: reads its saved port and unified key from its own data folder, probes the gateway's `/v1/models`, and reports what it found. The key never leaves the server. |
| `entries.ts` | Converts stored messages and tool runs into the flat list of chat entries the browser renders. |
| `protocol.ts` | Shared TypeScript shapes for everything the server sends to the browser, including `teamAssignments`, `teamMessages` and the live `teamBusy` flag. |

### `src/web/public/` — the browser app

| File | Responsibility |
| --- | --- |
| `index.html` | Minimal page shell; JavaScript builds the rest. Also has the favicon reference. |
| `app.js` | Main browser logic: loads state, connects to the SSE stream, renders the office shell, chat, tabs, model picker, hire modal, setup screen and action handlers. It also syncs teammate names with the server and runs the Team line assign/message dialogs. |
| `office.js` | Original isometric office drawn on a canvas: floor, walls, desks, characters, animation for working/awaiting states, click hit-testing, and floating name tags. |
| `views.js` | Builders for the Chat empty state, Tasks board, Activity list and Office tab (including the Team line card, teammate controls and recent call feed). |
| `team.js` | Local team metadata (names, roles, colours) stored in `localStorage`, and mapping sessions to teammates. |
| `ui.js` | Tiny DOM helpers (`el`, `append`, icons, toasts) used everywhere. Only safe DOM methods are used — no `innerHTML`. |
| `markdown.js` | A small DOM-only Markdown renderer for assistant messages. |
| `icons.js` | Inline SVG icon paths. |
| `styles.css` | All styling, including responsive layouts for tablet and phone. |
| `fonts/` | Bundled pixel fonts and their licence files. |

---

## 4. How the pieces talk to each other

```text
 Browser (Harness HQ)                Node web server                  Agent + tools               FreeLLMAPI
 ─────────────────────               ───────────────                  ─────────────               ──────────
 Click / type message  ──POST──▶  /api/turn  ──▶  WebRuntime  ──▶  Agent loop  ──stream──▶  /v1/chat/completions
                                   │                 │                 │
 Live text, approvals  ◀──SSE────  /api/events  ◀───┤  events         │  calls tools (read, write, bash…)
 Updated snapshots     ◀──SSE────  state            │                 │  asks approval when needed
                                   │                 ▼                 ▼
                                   │            SessionStore  ──▶  SQLite file (~/.harness/harness.db)
                                   ▼
 Get models / setup   ──GET/POST─▶ /api/models, /api/detect-gateway, /api/connect-local
```

Step by step for a normal message:

1. You type in the Command Center and press Enter. The browser sends
   `POST /api/turn`.
2. `WebRuntime` checks that nothing else is running and starts an `Agent` turn.
3. The agent loop streams the reply from FreeLLMAPI through the gateway client.
4. Each text fragment is broadcast as an event; the browser writes it into the
   chat as it arrives.
5. If the model asks for a tool, the agent either runs it (read-only tools in
   Plan mode or Build mode, depending on the tool and permissions) or asks you
   first. The request appears as an approval card; your click sends
   `POST /api/approval`.
6. Tool results go back to the model and the loop continues until the model
   answers without calling another tool.
7. Messages, tool calls, usage numbers and file snapshots are saved in SQLite.
   The browser receives a fresh state snapshot at the end.

Other actions follow the same pattern: `POST /api/model` changes this
session's model, `/api/mode` switches Plan/Build, `/api/undo` restores the last
turn's file changes, `/api/compact` summarises a long conversation,
`/api/session/new` and `/api/session/select` switch conversations, and
`/api/setup` saves gateway settings.

### How the Team line moves data

```text
 Browser (Office tab)             Node web server / WebRuntime          Other desk's Agent       Model gateway
 ────────────────────             ─────────────────────────────         ────────────────────     ─────────────
 Names/roles in localStorage ───▶ POST /api/team/sync
 Assign model button ───────────▶ POST /api/team/assign  ──▶ checks specific model, updates
                                                            team_assignments + session model
 Message dialog ────────────────▶ POST /api/team/message ──▶ Agent(read-only: read/glob/grep) ──▶ recipient's assigned model
 Reply card + Recent calls ◀──── state / SSE             ◀── stores reply in recipient session
                                                              and team_messages
```

1. **Names sync**: when the office loads or someone is hired, `app.js` sends
   the roster names and roles to `POST /api/team/sync`. The backend keeps them
   in memory so prompts, lookup by name and error messages use the same names
   the office shows. Unknown session ids and ids from other folders are ignored.
2. **Assigning a model**: **Assign model** calls `POST /api/team/assign` with
   `{ sessionId, model }`. The runtime rejects router ids (`auto`, `auto:*`,
   `fusion`), saves the row in `team_assignments`, and changes that desk's
   session model to match. Sending an empty model clears the assignment. The
   normal model picker (`POST /api/model`) also keeps these two in sync:
   choosing a specific model assigns it, choosing a router clears it. The
   browser then receives a new state snapshot with `teamAssignments`.
3. **A message from the Office tab**: **Message** calls
   `POST /api/team/message` with `{ to, message }`. The runtime checks that
   both the current desk and the target desk have an open Team line, then
   starts a consultation on the recipient's own session and assigned model.
4. **A message from chat**: if the current desk is open, the web agent is also
   offered the `message_teammate` tool. The model calls it with `{ to, message }`
   and the same consultation runs; the reply is returned as the tool result so
   the model can use it in its answer.
5. **Read-only consultation**: the recipient's agent runs in consultation mode
   with `consult: true`, a maximum of 6 steps, and only `read`, `glob` and
   `grep`. Any approval request is automatically denied because those tools
   never need one. Its events are not broadcast to the live UI, so the other
   desk's view is not disturbed. The prompt tells it who sent the message and
   that it is helping another teammate in the same project folder.
6. **Storage and feed**: the question is saved in the recipient's own session
   as a user message, the reply is saved as its assistant message, and the
   exchange is added to `team_messages`. `GET /api/state` and SSE snapshots
   include the latest calls (text clipped for the feed), so the Office tab feed
   and reply dialogs update automatically and survive a reload.
7. **One thing at a time**: while a Team line call runs, `live.teamBusy` is
   true. The UI disables competing actions, and the backend returns `409` for
   turns, mode/model changes, session switches, compaction, undo, setup,
   reconnect and another Team line call until it finishes. `POST /api/abort`
   stops the call in progress.

---

## 5. Connecting FreeLLMAPI

The FreeLLMAPI desktop app runs a local server (default `http://127.0.0.1:31415/v1`)
and keeps its unified API key in its own database on your computer.

- **Detection** (`GET /api/detect-gateway` → `local-gateway.ts`): the server reads
  FreeLLMAPI's saved port, adds the well-known ports 31415 and 3001, and requests
  `/v1/models` from each. A normal model list or an "Invalid API key" reply both
  prove the gateway is there.
- **One-click connect** (`POST /api/connect-local`): the server reads the unified
  key from FreeLLMAPI's database, saves the gateway address and key into
  Harness's own config, picks a ready model (preferring your existing model, then
  a router such as `auto`), and reports how many models are ready. The key is
  never sent to the browser — only a masked hint is ever shown.
- **Manual setup**: the setup form can also save any OpenAI-compatible URL, key
  and model. The default address is `http://127.0.0.1:31415/v1`.
- **Later reconnects**: the Office tab has a **Reconnect FreeLLMAPI** button for
  when the desktop app changes port or key. It keeps the current desk's model.
- **Model picker**: lists models from the gateway, splits them into "Ready to
  use" and "Unavailable", shows friendly names, context sizes and router tags,
  adds a filter when there are many models, and lets you type any model id by
  hand. Its header explains whether the current desk's Team line is open or
  locked. Picking a specific model opens that desk's Team line; picking a
  router such as `auto` or `fusion` locks it again.

---

## 6. Safety and privacy

- The server only listens on `127.0.0.1` and rejects requests whose `Host`
  header is not localhost.
- Every page/API request needs the secret access token from the printed link,
  stored in an HttpOnly, SameSite=Strict cookie. The server compares tokens in
  constant time.
- POST requests must come from the same origin, which blocks cross-site form
  attacks.
- The Content-Security-Policy allows scripts and styles only from the same
  server, blocks inline scripts/styles and blocks the page from contacting other
  servers. That is why FreeLLMAPI discovery happens in the Node backend.
- The browser never receives the API key. Setup errors and the Office tab only
  show a masked hint.
- Agent file tools are locked to the current project folder, and edits or shell
  commands ask for approval in Build mode.
- **Team line checks happen on the server**, not only in the browser: even a
  hand-written request cannot message a desk that lacks an assigned specific
  model, use a router as an assignment, or message someone in another project
  folder. Names and ids are length-checked and cleaned before use.
- A consulted teammate is strictly read-only: only `read`, `glob` and `grep`
  are offered, approvals are denied by default, and it runs on its own session
  and assigned model without popping dialogs or edits into the sender's chat.
- Team line requests are refused with `409` while another turn, compaction or
  Team line call is running; the browser shows the busy state and can abort the
  call with the normal stop button.

---

## 7. Configuration and data

- **Config file**: `~/.harness/config.json` (or under `HARNESS_HOME`), holding
  `baseUrl`, `apiKey`, `model` and optional limits such as `maxSteps` and
  `contextTokens`.
- **Environment overrides**: `FREELLMAPI_BASE_URL`, `FREELLMAPI_API_KEY`,
  `HARNESS_MODEL`, `HARNESS_HOME`.
- **Database**: `~/.harness/harness.db` with sessions, messages, tool calls,
  snapshots, summaries, and the schema-version-2 Team line tables
  `team_assignments` (desk session id → specific model) and `team_messages`
  (sender, recipient, models, message, reply, time).
- **Team metadata** (names, roles, colours per session id) is kept in the
  browser's `localStorage` under `harness-hq.team.v1` and synced to the server
  while the office is open; the conversations and Team line assignments/calls
  themselves live in SQLite, so they survive a reload or restart.
- The `message_teammate` tool is registered only for web-runtime agents; the
  terminal tool list and Plan/Build tool lists are unchanged.

---

## 8. Running tests and checks

```powershell
npm.cmd run typecheck   # TypeScript checks (Windows; use npm on macOS/Linux)
npm.cmd test            # All automated tests (agent, tools, gateway, web, CLI)
npm.cmd run mock        # Start the fake gateway on http://127.0.0.1:3001/v1
```

The test suite uses temporary folders and a fake provider, so it never touches
your real `~/.harness` data or the network. `test/web.test.ts` covers the web
runtime and HTTP server, and `test/local-gateway.test.ts` covers FreeLLMAPI
detection. The Team line tests cover assignment persistence, router rejection,
the two-desk lock rule, the `/api/team/*` routes, the read-only tools offered
to a consulted model, and the `message_teammate` tool call path.
