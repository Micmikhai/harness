/* ==========================================================================
   LINE INPUT  (src/ui/input.ts)
   One small class that reads lines from the user: the REPL prompt, approval
   questions and `harness init` all use it.

   Two modes:
   - Interactive terminal (TTY): a fresh readline interface is created for
     each question. Readline gives editing keys, history (Up/Down) and
     Ctrl+C handling while the question is open, then hands the terminal back
     in normal "cooked" mode. That is what lets Ctrl+C during a running turn
     reach the process as a normal SIGINT, which the REPL uses to stop the
     model or the running command.
   - Piped input (not a TTY): one persistent readline interface and a queue
     of lines, so `echo "question" | harness` style input is not lost.

   Ctrl+C while a question is open goes to the optional onInterrupt handler:
   - "cancel"   -> this ask() returns null
   - a string   -> that hint is printed, the typed text is cleared and the
                   same question is asked again (e.g. "press Ctrl+C again")
   ========================================================================== */

import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export type InterruptResponse = "cancel" | "reprompt" | (string & {});

export interface AskOptions {
  /** Called on Ctrl+C while this question is open. Default: "cancel". */
  onInterrupt?: () => InterruptResponse;
  /** If aborted, the question is cancelled and ask() resolves to null. */
  signal?: AbortSignal;
}

export class LineReader {
  private readonly input: NodeJS.ReadStream | Readable;
  private readonly output: NodeJS.WriteStream | Writable;
  private readonly isTTY: boolean;
  private history: string[] = [];
  private disposed = false;

  // Non-TTY mode
  private persistent: Interface | null = null;
  private pendingLines: string[] = [];
  private pendingWaiters: ((line: string | null) => void)[] = [];
  private eof = false;

  constructor(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stdout) {
    this.input = input;
    this.output = output;
    const inputTTY = Boolean((input as NodeJS.ReadStream).isTTY);
    const outputTTY = Boolean((output as NodeJS.WriteStream).isTTY);
    this.isTTY = inputTTY && outputTTY;
  }

  /** Show `promptText` and wait for one line. Returns null on Ctrl+C/EOF. */
  async ask(promptText: string, options: AskOptions = {}): Promise<string | null> {
    if (this.disposed) return null;
    if (options.signal?.aborted) return null;
    if (!this.isTTY) return this.askPiped(promptText, options);
    return this.askInteractive(promptText, options);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.persistent) {
      try {
        this.persistent.close();
      } catch {
        // already closed
      }
      this.persistent = null;
    }
  }

  // ------------------------------------------------------------- interactive

  private askInteractive(promptText: string, options: AskOptions): Promise<string | null> {
    return new Promise((resolve) => {
      const input = this.input as NodeJS.ReadStream;
      const output = this.output as NodeJS.WriteStream;
      const rl = createInterface({
        input,
        output,
        terminal: true,
        history: [...this.history],
        historySize: 200,
        removeHistoryDuplicates: true,
      });

      let settled = false;
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        try {
          rl.close();
        } catch {
          // already closed
        }
        resolve(value);
      };

      const onAbort = () => {
        output.write("\n");
        finish(null);
      };

      rl.on("line", (line) => {
        // Remember what the user typed for Up/Down history (newest first,
        // duplicates moved to the front, capped at 200 entries).
        if (line.trim().length > 0) {
          this.history = [line, ...this.history.filter((entry) => entry !== line)].slice(0, 200);
        }
        finish(line);
      });
      rl.on("close", () => finish(null));
      rl.on("SIGINT", () => {
        const action = options.onInterrupt ? options.onInterrupt() : "cancel";
        if (action === "cancel") {
          output.write("\n");
          finish(null);
          return;
        }
        // Clear whatever was typed and ask again, optionally with a hint.
        try {
          rl.write(null, { ctrl: true, name: "u" });
        } catch {
          // clearing is best-effort
        }
        if (typeof action === "string" && action.length > 0) {
          output.write(`\n${action}\n`);
        } else {
          output.write("\n");
        }
        rl.setPrompt(promptText);
        rl.prompt();
      });

      if (options.signal) {
        if (options.signal.aborted) {
          finish(null);
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      rl.setPrompt(promptText);
      rl.prompt();
    });
  }

  // ------------------------------------------------------------------ piped

  private ensurePersistent(): Interface {
    if (this.persistent) return this.persistent;
    const rl = createInterface({ input: this.input as Readable, terminal: false, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const waiter = this.pendingWaiters.shift();
      if (waiter) waiter(line);
      else this.pendingLines.push(line);
    });
    rl.on("close", () => {
      this.eof = true;
      while (this.pendingWaiters.length > 0) {
        const waiter = this.pendingWaiters.shift();
        waiter?.(null);
      }
    });
    this.persistent = rl;
    return rl;
  }

  private askPiped(promptText: string, options: AskOptions): Promise<string | null> {
    this.ensurePersistent();
    this.output.write(promptText);

    if (this.pendingLines.length > 0) {
      const line = this.pendingLines.shift() as string;
      return Promise.resolve(line);
    }
    if (this.eof) return Promise.resolve(null);

    return new Promise((resolve) => {
      let settled = false;
      const waiter = (line: string | null) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        resolve(line);
      };
      const onAbort = () => {
        const index = this.pendingWaiters.indexOf(waiter);
        if (index >= 0) this.pendingWaiters.splice(index, 1);
        if (!settled) {
          settled = true;
          resolve(null);
        }
      };
      if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
      this.pendingWaiters.push(waiter);
    });
  }
}
