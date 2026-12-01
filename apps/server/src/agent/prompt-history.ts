import type { ProviderChatMessage } from "@nami/agent-contracts";
import { composeProviderChatMessageContent, type AgentMessageAttachmentInput } from "./attachment-content.js";
import { renderToolEvidence, type AgentToolEvidence } from "./tool-evidence.js";

/**
 * Provider-history projection.
 *
 * Extracted from run-engine.ts (line-count ratchet) so the prompt builder can
 * keep growing. The rules are unchanged:
 *  - revoked turns never reach the model;
 *  - empty error turns are dropped (some providers reject empty assistant
 *    messages, which would turn a transient failure into a send loop);
 *  - mail-context turns are dropped when the provider is not authorized to
 *    receive mail content;
 *  - the history is capped at 14 turns and cannot start with an assistant
 *    turn (Anthropic/Gemini reject that shape);
 *  - tool evidence is rendered only for the immediately preceding assistant
 *    turn, and only as untrusted metadata.
 */

export type ProviderReference = {
  subject: string;
  sender: string;
  sentAt: string;
  excerpt: string;
};

export type HistoryMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  state: string;
  revoked?: boolean;
  attachments?: readonly AgentMessageAttachmentInput[];
  quote?: string;
  references?: readonly { id: string }[];
  toolEvidence?: AgentToolEvidence;
  mailContextIncluded?: boolean;
};

function referenceBlockFor(
  message: Pick<HistoryMessage, "references">,
  resolved: ReadonlyMap<string, ProviderReference>,
): string {
  const refs = (message.references ?? [])
    .map((reference) => resolved.get(reference.id))
    .filter((reference): reference is ProviderReference => reference !== undefined);
  if (!refs.length) return "";
  return refs.map((reference, index) => [
    `[REFERENCED MAIL ${index + 1}]`,
    `Subject: ${reference.subject}`,
    `From: ${reference.sender}`,
    `Date: ${reference.sentAt}`,
    reference.excerpt,
    "[/REFERENCED MAIL]",
  ].join("\n")).join("\n\n");
}

export function buildProviderHistory(options: {
  messages: readonly HistoryMessage[];
  currentUserMessage: HistoryMessage;
  currentUserContent: string;
  resolvedReferences: ReadonlyMap<string, ProviderReference>;
  allowMailContext: boolean;
}): ProviderChatMessage[] {
  const { messages, currentUserMessage, currentUserContent, resolvedReferences, allowMailContext } = options;
  const history = [...messages, { ...currentUserMessage, content: currentUserContent, mailContextIncluded: false }]
    .filter((message) => message.role === "user" || message.role === "assistant")
    .filter((message) => !message.revoked)
    .filter((message) => !(message.state === "error" && !(message.content?.trim())))
    .filter((message) => allowMailContext || message.mailContextIncluded !== true)
    .slice(-14);
  // Only the turn immediately before the current question keeps its evidence.
  // If the preceding assistant turn has none (for example a plain reply), an
  // older tool turn is NOT replayed: stale evidence is worse than none.
  const precedingAssistant = [...history].reverse().find((message) => message.role === "assistant");
  const providerHistory = history.map((message) => {
    if (message.role === "assistant" && message.id === precedingAssistant?.id && message.toolEvidence) {
      return {
        role: "assistant",
        content: `${message.content}\n\n${renderToolEvidence(message.toolEvidence)}`,
      } satisfies ProviderChatMessage;
    }
    const referenceBlock = referenceBlockFor(message, resolvedReferences);
    if (message.id === currentUserMessage.id) {
      // User-chosen references lead the turn: the model must treat them as
      // user-introduced context, not as retrieval the agent did itself.
      const baseContent = composeProviderChatMessageContent(message.content, currentUserMessage.attachments ?? []);
      if (referenceBlock) {
        const content = typeof baseContent === "string"
          ? `${referenceBlock}\n\n${baseContent}`
          : [{ type: "text" as const, text: referenceBlock }, ...baseContent];
        return { role: message.role, content } satisfies ProviderChatMessage;
      }
      return { role: message.role, content: baseContent } satisfies ProviderChatMessage;
    }
    if (message.role === "user" && (message.quote || referenceBlock)) {
      const preamble = [referenceBlock, message.quote ? `"${message.quote}"` : ""].filter(Boolean).join("\n\n");
      const baseContent = composeProviderChatMessageContent(message.content, message.attachments);
      const content = typeof baseContent === "string"
        ? `${preamble}\n\nUser follow-up question: ${baseContent}`
        : [{ type: "text" as const, text: `${preamble}\n\nUser follow-up question:` }, ...baseContent];
      return { role: "user", content } satisfies ProviderChatMessage;
    }
    if (message.role === "user") {
      return { role: "user", content: composeProviderChatMessageContent(message.content, message.attachments) } satisfies ProviderChatMessage;
    }
    return { role: message.role, content: message.content } satisfies ProviderChatMessage;
  });
  // Native providers (Anthropic, Gemini) reject a conversation whose first
  // message is an assistant turn. A full history can slice to an odd length,
  // so drop a leading assistant turn to keep the conversation user-led.
  if (providerHistory.length > 0 && providerHistory[0]!.role === "assistant") providerHistory.shift();
  return providerHistory;
}
