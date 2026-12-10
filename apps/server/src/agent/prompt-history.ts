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

const historyMessageLimit = 14;

function canProjectMessage(message: HistoryMessage): boolean {
  return (message.role === "user" || message.role === "assistant")
    && !(message.state === "error" && !message.content.trim());
}

/** Earlier records tracked direct RAG/tool output, but never tracked quoted,
 * referenced, or already-derived history. Reconstruct that part at read time
 * so upgrading does not grant a cloud provider access to old replies. */
export function inferLegacyMailContext(history: readonly HistoryMessage[]): boolean {
  let projected = 0;
  for (let index = history.length - 1; index >= 0 && projected < historyMessageLimit; index--) {
    const message = history[index]!;
    if (!canProjectMessage(message)) continue;
    if (message.mailContextIncluded || (message.role === "user" && message.references?.length)) return true;
    // The current user message's quote has never been projected in its own turn.
    if (projected > 0 && message.role === "user" && message.quote) return true;
    projected++;
  }
  return false;
}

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
  resolveReferences: (ids: readonly string[]) => ReadonlyMap<string, ProviderReference>;
  allowMailContext: boolean;
}): { messages: ProviderChatMessage[]; mailContextIncluded: boolean } {
  const { messages, currentUserMessage, currentUserContent, resolveReferences, allowMailContext } = options;
  const history = [...messages, { ...currentUserMessage, content: currentUserContent, mailContextIncluded: false }]
    .filter((message) => canProjectMessage(message) && !message.revoked && (allowMailContext || !message.mailContextIncluded))
    .slice(-historyMessageLimit);
  // Native providers require a user-led conversation.
  if (history[0]?.role === "assistant") history.shift();
  const resolvedReferences = allowMailContext
    ? resolveReferences(history.flatMap((message) => message.references?.map((reference) => reference.id) ?? []))
    : new Map<string, ProviderReference>();
  let mailContextIncluded = false;
  // Only the turn immediately before the current question keeps its evidence.
  // If the preceding assistant turn has none (for example a plain reply), an
  // older tool turn is NOT replayed: stale evidence is worse than none.
  const precedingAssistant = [...history].reverse().find((message) => message.role === "assistant");
  const providerHistory = history.map((message) => {
    mailContextIncluded ||= message.mailContextIncluded === true;
    if (message.role === "assistant" && message.id === precedingAssistant?.id && message.toolEvidence) {
      return {
        role: "assistant",
        content: `${message.content}\n\n${renderToolEvidence(message.toolEvidence)}`,
      } satisfies ProviderChatMessage;
    }
    const referenceBlock = referenceBlockFor(message, resolvedReferences);
    mailContextIncluded ||= Boolean(referenceBlock);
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
    // App-provided quotes may contain an older answer or mail text. The host
    // has no source id for that text, so only replay it with mail consent.
    const quote = allowMailContext ? message.quote : undefined;
    if (message.role === "user" && (quote || referenceBlock)) {
      mailContextIncluded ||= Boolean(quote);
      const preamble = [referenceBlock, quote ? `"${quote}"` : ""].filter(Boolean).join("\n\n");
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
  return { messages: providerHistory, mailContextIncluded };
}
