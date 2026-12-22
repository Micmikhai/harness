/* ==========================================================================
   TERMINAL RENDERER  (src/ui/render.ts)
   The "face" of the agent: takes AgentEvents from the loop and prints them
   in a readable way.

   Layout of a typical turn:

     ● read src/app.ts
       ✓ 1 of 120 lines
     ● edit src/app.ts
       ✓ edited src/app.ts (+2 -1)
     Here is the explanation the model wrote...
     ── 4.2s · 2 steps · 1,204 tokens · via auto → provider/model

   Everything that comes from the model, the gateway or a file is passed
   through terminalSafe() first, so malicious or broken text cannot inject
   terminal escape sequences (for example clipboard writes).
   ========================================================================== */

import type { AgentEvent, TurnResult } from "../agent/events.ts";
import { formatDuration, formatNumber, terminalSafe } from "../util/text.ts";
import { bold, cyan, dim, green, magenta, red, yellow } from "./ansi.ts";

export interface RendererOptions {
  /** Where to write. Defaults to process.stdout. Tests pass a collector. */
  write?: (text: string) => void;
  /** Show the model's reasoning ("thinking") text dimmed. Default true. */
  showReasoning?: boolean;
}

export class Renderer {
  private readonly write: (text: string) => void;
  private showReasoning: boolean;
  /** True when streamed text is mid-line (no trailing newline yet). */
  private midLine = false;
  private reasoningOpen = false;

  constructor(options: RendererOptions = {}) {
    this.write = options.write ?? ((text: string) => process.stdout.write(text));
    this.showReasoning = options.showReasoning ?? true;
  }

  setShowReasoning(value: boolean): void {
    this.showReasoning = value;
  }

  /** Finish any open streamed line so new output starts cleanly. */
  ensureNewLine(): void {
    if (this.midLine || this.reasoningOpen) {
      this.write("\n");
      this.midLine = false;
      this.reasoningOpen = false;
    }
  }

  onEvent(event: AgentEvent): void {
    switch (event.type) {
      case "step_start":
      case "usage":
        break;

      case "reasoning_delta": {
        if (!this.showReasoning) break;
        const text = terminalSafe(event.text);
        if (text.length === 0) break;
        if (!this.reasoningOpen) {
          this.ensureNewLine();
          this.write(dim("✻ "));
          this.reasoningOpen = true;
          this.midLine = true;
        }
        // Indent wrapped reasoning lines so they read as a block.
        this.write(dim(text.replace(/\n/g, "\n  ")));
        this.midLine = !text.endsWith("\n");
        break;
      }

      case "text_delta": {
        const text = terminalSafe(event.text);
        if (text.length === 0) break;
        if (this.reasoningOpen) {
          this.write("\n");
          this.reasoningOpen = false;
          this.midLine = false;
        }
        this.write(text);
        this.midLine = !text.endsWith("\n");
        break;
      }

      case "text_end":
        this.ensureNewLine();
        break;

      case "tool_start": {
        this.ensureNewLine();
        this.write(`${magenta("●")} ${bold(terminalSafe(event.title))}\n`);
        break;
      }

      case "tool_end": {
        const summary = terminalSafe(event.summary);
        const mark = event.ok ? green("✓") : red("✗");
        this.write(`  ${mark} ${event.ok ? dim(summary) : red(summary)}\n`);
        break;
      }

      case "mode_change": {
        this.ensureNewLine();
        const how = event.by === "agent" ? "Switched to" : "Mode:";
        this.write(`${cyan("◆")} ${how} ${bold(event.to.toUpperCase())}${event.by === "agent" ? " mode" : ""}\n`);
        break;
      }

      case "notice": {
        this.ensureNewLine();
        const message = terminalSafe(event.message);
        if (event.level === "warn") this.write(`${yellow("!")} ${yellow(message)}\n`);
        else if (event.level === "error") this.write(`${red("✗")} ${red(message)}\n`);
        else this.write(`${cyan("i")} ${dim(message)}\n`);
        break;
      }

      case "turn_end":
        this.renderTurnEnd(event.result);
        break;
    }
  }

  private renderTurnEnd(result: TurnResult): void {
    this.ensureNewLine();
    if (result.reason === "aborted") {
      this.write(dim(`── stopped after ${formatDuration(result.durationMs)}`) + "\n\n");
      return;
    }
    const parts: string[] = [formatDuration(result.durationMs), `${result.steps} step${result.steps === 1 ? "" : "s"}`];
    if (result.usage.totalTokens > 0) parts.push(`${formatNumber(result.usage.totalTokens)} tokens`);
    if (result.routedVia) parts.push(`via ${terminalSafe(result.routedVia)}`);
    this.write(dim(`── ${parts.join(" · ")}`) + "\n\n");
  }
}
