/* ==========================================================================
   PERMISSION GATE  (src/agent/permissions.ts)
   Decides whether a tool call may run, and asks the user when needed.

   Rules:
   - read / none tools (read, glob, grep, todowrite, switch_mode): always run
   - write / exec tools (edit, write, bash): ask every time, unless the user
     answered "always" for that tool earlier in this session
   - Plan mode: write / exec tools are refused outright (second line of
     defence, even though the model is not offered those tools)
   - switching Plan -> Build asks the user to confirm first; Build -> Plan
     is immediate

   If the user stops the turn (Ctrl+C) while being asked, the answer counts
   as "deny", never as "allow".
   ========================================================================== */

import type { Mode } from "../types.ts";
import type { ApprovalAsker, ToolAccess } from "../tools/types.ts";

export interface AuthorizeToolInput {
  name: string;
  access: ToolAccess;
  /** Short heading shown above the approval question, e.g. "edit src/app.ts". */
  title: string;
  /** Diff or command shown before asking. */
  preview?: string;
}

export class PermissionGate {
  private mode: Mode;
  private readonly ask: ApprovalAsker;
  /** Tools the user chose to always allow for the rest of this session. */
  private readonly sessionAllowed = new Set<string>();

  constructor(options: { mode: Mode; ask: ApprovalAsker }) {
    this.mode = options.mode;
    this.ask = options.ask;
  }

  getMode(): Mode {
    return this.mode;
  }

  setMode(mode: Mode): void {
    this.mode = mode;
  }

  /** Tool names allowed without asking (for /status or debugging). */
  sessionAllowedTools(): string[] {
    return [...this.sessionAllowed];
  }

  /**
   * Should this tool call run?
   * Returns "allow" or "deny". Never throws.
   */
  async authorize(input: AuthorizeToolInput, signal?: AbortSignal): Promise<"allow" | "deny"> {
    if (input.access === "read" || input.access === "none") return "allow";
    if (this.mode === "plan") return "deny";
    if (this.sessionAllowed.has(input.name)) return "allow";
    if (signal?.aborted) return "deny";

    try {
      const decision = await this.ask(
        {
          kind: "tool",
          toolName: input.name,
          title: input.title,
          preview: input.preview,
          question: `Allow ${input.name}?`,
        },
        signal,
      );
      if (decision === "deny") return "deny";
      if (decision === "always") this.sessionAllowed.add(input.name);
      return "allow";
    } catch {
      return "deny";
    }
  }

  /**
   * Confirm a mode switch. Build -> Plan is always allowed silently;
   * Plan -> Build asks the user. Returns true when the switch may happen.
   */
  async confirmModeSwitch(from: Mode, to: Mode, reason: string | undefined, signal?: AbortSignal): Promise<boolean> {
    if (from === to) return true;
    if (to === "plan") return true;
    if (signal?.aborted) return false;

    try {
      const decision = await this.ask(
        {
          kind: "mode",
          title: "Switch from Plan to Build mode",
          preview: reason && reason.trim().length > 0 ? `Reason: ${reason.trim()}` : undefined,
          question: "Switch to Build mode? You will then be asked to approve each file change and shell command.",
        },
        signal,
      );
      return decision !== "deny";
    } catch {
      return false;
    }
  }
}
