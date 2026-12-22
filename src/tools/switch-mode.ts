/* ==========================================================================
   SWITCH_MODE TOOL  (src/tools/switch-mode.ts)
   The model calls this when the user tells it (in normal language) to plan
   instead of build, or to stop planning and start building, e.g.
   "don't code yet, just plan" or "ok, go ahead and implement it".

   The tool itself only delegates to ctx.switchMode(), which the agent loop
   implements:
   - Build -> Plan : happens immediately
   - Plan  -> Build: the user is asked to confirm first
   Either way the result is returned to the model as text so it knows what
   happened and can continue or stay put.
   ========================================================================== */

import { z } from "zod";
import type { ToolSpec } from "./types.ts";

const schema = z.object({
  mode: z
    .enum(["plan", "build"])
    .describe('Target mode: "plan" to only inspect the project and design a solution, "build" to edit files and run commands.'),
  reason: z.string().max(500).optional().describe("One short sentence for the user explaining why the mode should change."),
});

export const switchModeTool: ToolSpec<typeof schema> = {
  name: "switch_mode",
  description:
    "Switch between Plan mode (read-only: look at code, design a solution, no changes) and Build mode (edit files, run commands). Call this when the user asks to plan, design or discuss something before changing code, or when they say to go ahead and implement the plan. Switching from Plan to Build asks the user for confirmation.",
  schema,
  access: "none",
  planAllowed: true,

  async execute(args, ctx) {
    const result = await ctx.switchMode(args.mode, args.reason ?? "");
    return {
      ok: result.ok,
      content: result.message,
      summary: result.ok ? `mode → ${args.mode}` : "mode unchanged",
    };
  },
};
