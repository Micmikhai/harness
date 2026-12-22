/* ==========================================================================
   TOOL REGISTRY  (src/tools/registry.ts)
   The one list of every tool the model can call.

   Responsibilities:
   - list tools available in a mode (Plan mode hides tools that change things)
   - convert each tool's Zod schema into JSON Schema for the model
   - parse and validate the JSON arguments the model sends back

   Validation happens twice on purpose: once here from the model's raw text,
   and the result is Zod's typed object, so tool code can trust its inputs.
   ========================================================================== */

import { z } from "zod";
import type { Mode, ToolDefinition } from "../types.ts";
import type { ToolSpec } from "./types.ts";
import { bashTool } from "./bash.ts";
import { editTool } from "./edit.ts";
import { globTool } from "./glob.ts";
import { grepTool } from "./grep.ts";
import { readTool } from "./read.ts";
import { switchModeTool } from "./switch-mode.ts";
import { todoTool } from "./todo.ts";
import { writeTool } from "./write.ts";

/** Order here is the order the model sees. */
const ALL_TOOLS: ToolSpec[] = [readTool, globTool, grepTool, editTool, writeTool, bashTool, todoTool, switchModeTool];

const BY_NAME = new Map<string, ToolSpec>(ALL_TOOLS.map((tool) => [tool.name, tool]));

export function getTool(name: string): ToolSpec | undefined {
  return BY_NAME.get(name);
}

export function allToolNames(): string[] {
  return ALL_TOOLS.map((tool) => tool.name);
}

/** Tools the model is allowed to call in the given mode. */
export function toolsForMode(mode: Mode): ToolSpec[] {
  return ALL_TOOLS.filter((tool) => (mode === "build" ? true : tool.planAllowed));
}

const schemaCache = new Map<string, Record<string, unknown>>();

function jsonSchemaFor(tool: ToolSpec): Record<string, unknown> {
  const cached = schemaCache.get(tool.name);
  if (cached) return cached;
  // io: "input" describes what the caller may SEND (fields with defaults
  // are optional), which is what the model needs to know.
  const schema = z.toJSONSchema(tool.schema, { io: "input" }) as Record<string, unknown>;
  delete schema.$schema;
  schemaCache.set(tool.name, schema);
  return schema;
}

/** The tool list in the shape the OpenAI SDK sends to the model. */
export function toolDefinitionsForMode(mode: Mode): ToolDefinition[] {
  return toolsForMode(mode).map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: jsonSchemaFor(tool),
    },
  }));
}

export type ParsedArguments = { ok: true; args: unknown } | { ok: false; error: string };

/** Parse the raw JSON string the model produced for a tool call. */
export function parseToolArguments(raw: string): ParsedArguments {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Tool arguments were empty. Send a JSON object matching the tool's parameters." };
  }
  try {
    const value: unknown = JSON.parse(trimmed);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, error: "Tool arguments must be a JSON object, for example {\"filePath\": \"src/app.ts\"}." };
    }
    return { ok: true, args: value };
  } catch (error) {
    return {
      ok: false,
      error: `Tool arguments are not valid JSON (${(error as Error).message}). Send one complete JSON object matching the tool's parameters.`,
    };
  }
}

export type ValidationResult = { ok: true; args: unknown } | { ok: false; error: string };

/** Check parsed arguments against the tool's Zod schema. */
export function validateToolArguments(tool: ToolSpec, args: unknown): ValidationResult {
  const parsed = tool.schema.safeParse(args);
  if (parsed.success) return { ok: true, args: parsed.data };
  const details = parsed.error.issues
    .map((issue) => {
      const where = issue.path.map((part) => String(part)).join(".") || "(root)";
      return `${where}: ${issue.message}`;
    })
    .join("; ");
  return { ok: false, error: `Invalid arguments for ${tool.name}: ${details}. Fix the arguments and call the tool again.` };
}
