# Harness HQ

A personal coding agent that runs on your computer, talks to models through **FreeLLMAPI**, and opens as a small pixel-art office called **The Floor**.

Every teammate on the floor is a real Harness session with its own conversation, model and history. You can chat, approve file edits and commands, switch between Plan and Build modes, assign specific models to desks, and let teammates' models ask each other for help over the **Team line**.

## Requirements

- Node.js 24 or newer
- FreeLLMAPI desktop app running locally (default `http://127.0.0.1:31415/v1`)

## Quick start

```bash
npm install
npm start
```

`npm start` opens the local web UI in your browser and prints an access link. If the browser does not open, use the printed `http://127.0.0.1:<port>/?token=...` link.

On first run, open the setup card and click **Connect FreeLLMAPI** (or enter the gateway base URL, API key and default model by hand). The key is stored locally and never sent back to the browser.

Prefer the terminal?

```bash
node src/cli.ts --repl
node src/cli.ts -p "summarize this project"
node src/cli.ts init      # save FreeLLMAPI settings
node src/cli.ts doctor    # check config, database and gateway
node src/cli.ts models    # list ready models
```

## What's inside

- **Office floor**: an original, code-drawn isometric office with a canvas scene and a team roster.
- **Command Center**: Chat, Tasks, Activity and Office tabs, streaming replies, approvals for edits and shell commands, Plan/Build modes, undo and conversation compaction.
- **Team line**: assign one specific model to two desks (routers like `auto`, `auto:coding` and `fusion` do not count), then message a teammate from the Office tab or let a model call the `message_teammate` tool. Consults are read-only (`read`, `glob`, `grep`) and the reply is saved with the conversation.
- **Local only**: the server listens on `127.0.0.1`, uses a one-time access token, strict CSP, same-origin checks and file tools locked to the current project folder.

## Project layout

| Folder | What it does |
| --- | --- |
| `src/cli.ts` | Command-line entry point and argument handling |
| `src/agent/` | The agent loop, prompts, approvals and mode handling |
| `src/tools/` | Tools the model can call (`read`, `edit`, `write`, `bash`, `grep`, `glob`, `todo`, `switch_mode`, `message_teammate`) |
| `src/gateway/` | FreeLLMAPI / OpenAI-compatible client and model listing |
| `src/session/` | SQLite storage for sessions, messages, snapshots, team assignments and Team line calls |
| `src/web/` | Local web server, runtime bridge, SSE events and static UI |
| `src/web/public/` | Dependency-free browser app, Markdown renderer, canvas office and styles |
| `src/ui/` | Terminal interface |
| `test/` | Node test runner tests |

For the full beginner-friendly walkthrough of the architecture, data flow and stack, see [PROJECT_DOCUMENTATION.md](./PROJECT_DOCUMENTATION.md).

## Development

```bash
npm run typecheck   # TypeScript check
npm test            # Node test runner (no network needed)
npm run mock        # local mock gateway for experiments
npm run smoke       # smoke-test a running gateway
```

The web app uses only built-in browser APIs and local fonts, with no frontend build step or npm runtime dependencies beyond the existing server.

## Data and privacy

Settings are saved in `~/.harness/config.json` (override the folder with `HARNESS_HOME`). Conversations and Team line records live in `~/.harness/harness.db`. The FreeLLMAPI API key stays on the server side; browser responses only ever include a masked hint.
