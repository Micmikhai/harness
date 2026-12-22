/* ==========================================================================
   COMPACT  (src/agent/compact.ts)
   Implements /compact: asks the model to compress the whole conversation
   into a short handover summary, then remembers:
     - the summary text on the session
     - the id of the last message the summary covers (summary_upto)
   From then on the model gets the summary plus only the messages after that
   id, instead of the full transcript. The original messages stay in SQLite;
   compaction never deletes history.

   Running /compact again merges the previous summary with the new messages.
   ========================================================================== */

import type { HarnessConfig } from "../config.ts";
import type { ChatProvider } from "../gateway/client.ts";
import type { SessionStore, StoredMessage } from "../session/store.ts";
import type { ChatMessage, Usage } from "../types.ts";
import { truncateMiddle } from "../util/text.ts";

const MAX_TRANSCRIPT_CHARS = 55_000;
const MAX_TOOL_BLOCK_CHARS = 1_500;

export interface CompactResult {
  ok: boolean;
  message: string;
  summarizedMessages: number;
  usage?: Usage;
  routedVia?: string | null;
  model?: string;
}

export interface CompactOptions {
  provider: ChatProvider;
  store: SessionStore;
  config: HarnessConfig;
  sessionId: string;
  model: string;
  signal?: AbortSignal;
}

/** Turn stored messages into plain text a model can summarise. */
export function formatTranscriptForSummary(messages: StoredMessage[]): string {
  const blocks: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      blocks.push(`USER:\n${message.content}`);
    } else if (message.role === "assistant") {
      const calls =
        message.toolCalls && message.toolCalls.length > 0
          ? `\n[tool calls: ${message.toolCalls.map((call) => `${call.name}(${oneLineText(call.arguments, 200)})`).join("; ")}]`
          : "";
      blocks.push(`ASSISTANT:\n${message.content}${calls}`);
    } else {
      blocks.push(`TOOL RESULT (${message.toolName ?? "tool"}):\n${truncateMiddle(message.content, MAX_TOOL_BLOCK_CHARS)}`);
    }
  }
  const transcript = blocks.join("\n\n");
  return transcript.length > MAX_TRANSCRIPT_CHARS ? truncateMiddle(transcript, MAX_TRANSCRIPT_CHARS) : transcript;
}

function oneLineText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, max - 1) + "…";
}

const SUMMARY_SYSTEM_PROMPT = [
  "You compress coding-agent conversations into a compact handover note for another assistant that will continue the work.",
  "Keep: the user's goal and preferences, decisions made, files created or changed and what changed in them, important facts discovered (commands run, errors, versions), what is already done, and what remains or is blocked.",
  "Drop: small talk, repeated tool output, and details that no longer matter.",
  "Use plain text with short bullet points under 500 words. Do not invent anything that is not in the conversation. Write in the language the user uses.",
].join(" ");

export async function compactConversation(options: CompactOptions): Promise<CompactResult> {
  const session = options.store.getSession(options.sessionId);
  if (!session) return { ok: false, message: "Session not found.", summarizedMessages: 0 };

  const messages = options.store.getMessages(session.id, session.summaryUpto);
  if (messages.length === 0) {
    return {
      ok: false,
      message: session.summary ? "Nothing new to compact since the last summary." : "Nothing to compact yet.",
      summarizedMessages: 0,
    };
  }

  const transcript = formatTranscriptForSummary(messages);
  const previous = session.summary ? `Existing summary of even earlier messages (merge its useful facts into the new summary):\n${session.summary}\n\n` : "";
  const userPrompt = `${previous}New conversation to add to the summary:\n\n${transcript}\n\nWrite the updated handover summary now.`;

  const chat: ChatMessage[] = [
    { role: "system", content: SUMMARY_SYSTEM_PROMPT },
    { role: "user", content: userPrompt },
  ];

  try {
    const result = await options.provider.streamChat({
      model: options.model,
      messages: chat,
      temperature: 0.2,
      signal: options.signal,
    });
    const summary = result.text.trim();
    if (summary.length === 0) {
      return {
        ok: false,
        message: "The model returned an empty summary, so nothing was changed. Try /compact again.",
        summarizedMessages: 0,
        usage: result.usage ?? undefined,
      };
    }

    const upto = messages[messages.length - 1].id;
    options.store.updateSession(session.id, { summary, summaryUpto: upto });
    if (result.usage) {
      options.store.logUsage(session.id, {
        model: result.model || options.model,
        routedVia: result.routedVia,
        usage: result.usage,
      });
    }
    return {
      ok: true,
      message: `Compacted ${messages.length} message${messages.length === 1 ? "" : "s"} into a summary of ${summary.length} characters.`,
      summarizedMessages: messages.length,
      usage: result.usage ?? undefined,
      routedVia: result.routedVia,
      model: result.model || options.model,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      summarizedMessages: 0,
    };
  }
}
