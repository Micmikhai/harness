/* ==========================================================================
   MESSAGE_TEAMMATE TOOL  (src/tools/message-teammate.ts)
   Lets one employee's model talk to another employee's model.

   The web runtime wires `ctx.messageTeammate`: it checks that both desks
   have a specific model assigned (not a router like auto/fusion), runs the
   recipient's session read-only on its own model, and returns the reply as
   this tool's result. In the terminal there is no team, so the tool is not
   offered at all.
   ========================================================================== */

import { z } from "zod";
import type { ToolSpec } from "./types.ts";

const schema = z.object({
  to: z
    .string()
    .min(1)
    .max(120)
    .describe("Name of the teammate to message (as shown in the team roster)."),
  message: z
    .string()
    .min(1)
    .max(4000)
    .describe("The question or update to send. Make it clear and self-contained; the teammate cannot see this conversation."),
});

export const messageTeammateTool: ToolSpec<typeof schema> = {
  name: "message_teammate",
  description:
    "Send a message to another teammate (another AI model working in this office) and wait for their reply. " +
    "Use it when a second model's perspective or a different teammate's help is useful. " +
    "It only works when both you and the recipient have a specific model assigned (routers like auto or fusion do not count). " +
    "The teammate can only read the project, not change it.",
  schema,
  access: "none",
  planAllowed: true,

  async execute(args, ctx) {
    if (!ctx.messageTeammate) {
      return {
        ok: false,
        content: "The Team line is not available in this Harness session.",
        summary: "Team line unavailable",
      };
    }
    return ctx.messageTeammate(args.to, args.message);
  },
};
