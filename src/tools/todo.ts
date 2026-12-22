/* ==========================================================================
   TODO TOOL  (src/tools/todo.ts)
   Lets the model keep a short task list while it works on something
   multi-step. The list lives on the session (saved in SQLite) and is shown
   in the system prompt on later steps, so the model does not forget where
   it is. This tool changes no files, so it runs without approval and is
   allowed in both Plan and Build mode.
   ========================================================================== */

import { z } from "zod";
import type { ToolSpec } from "./types.ts";

const schema = z.object({
  todos: z
    .array(
      z.object({
        content: z.string().min(1).max(300).describe("Short description of the task."),
        status: z.enum(["pending", "in_progress", "completed"]).describe("Current state of the task."),
      }),
    )
    .max(50)
    .describe("The COMPLETE updated todo list. It replaces the previous list, so include finished items too."),
});

export const todoTool: ToolSpec<typeof schema> = {
  name: "todowrite",
  description:
    "Create or update a short task list for multi-step work. Send the complete list every time. Use one item in_progress at a time and mark items completed as soon as they are done. Skip it for simple one-step tasks.",
  schema,
  access: "none",
  planAllowed: true,

  async execute(args, ctx) {
    ctx.todos.splice(0, ctx.todos.length, ...args.todos.map((item) => ({ content: item.content, status: item.status })));
    const total = ctx.todos.length;
    const done = ctx.todos.filter((item) => item.status === "completed").length;
    const lines = ctx.todos.map((item) => {
      const box = item.status === "completed" ? "[x]" : item.status === "in_progress" ? "[~]" : "[ ]";
      return `${box} ${item.content}`;
    });
    return {
      ok: true,
      content: `Todo list updated (${done}/${total} completed):\n${lines.join("\n")}`,
      summary: `${done}/${total} done`,
    };
  },
};
