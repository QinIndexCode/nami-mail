import type { ExternalMailMessageDetailOutput } from "@nami/agent-contracts";
import { estimateTokens } from "./context-budget.js";

/**
 * Aggregate cap for one `messages.batch_get` result. Ten full message bodies
 * can otherwise be tens of thousands of tokens in a single tool result. The
 * tool prunes here first (it knows which fields are bodies); the run engine's
 * generic shrinker is a second, coarser line of defence and does not assume
 * this cap is smaller than the outer per-result budget.
 */
export const MAX_BATCH_MESSAGES_TOKENS = 1_500;

export type BatchMessageDetail = ExternalMailMessageDetailOutput;

/**
 * Bound the aggregate size of one batch read, in request order, with three
 * tiers per message:
 *  1. the full detail fits → keep it;
 *  2. only metadata fits → keep the EXACT detail shape with `text` cleared and
 *     `bodyTruncated: true` (an omitted field would break the strict schema for
 *     the whole result);
 *  3. not even metadata fits → omit the entry entirely and keep trying the
 *     remaining messages, because a later, smaller message may still fit.
 * `omittedBodyCount` / `omittedMessageCount` let the model (and the user) see
 * that the list was truncated instead of silently receiving fewer messages.
 */
export function capBatchMessages(details: readonly BatchMessageDetail[]): {
  messages: BatchMessageDetail[];
  omittedBodyCount: number;
  omittedMessageCount: number;
} {
  const messages: BatchMessageDetail[] = [];
  let used = 16; // wrapper framing + top-level counters
  let omittedBodyCount = 0;
  let omittedMessageCount = 0;
  const budget = MAX_BATCH_MESSAGES_TOKENS - 64;

  for (const detail of details) {
    const fullTokens = estimateTokens(detail) + 2;
    if (used + fullTokens <= budget) {
      messages.push(detail);
      used += fullTokens;
      continue;
    }
    const metadataOnly: BatchMessageDetail = { ...detail, text: "", bodyTruncated: true };
    const metadataTokens = estimateTokens(metadataOnly) + 2;
    if (used + metadataTokens <= budget) {
      messages.push(metadataOnly);
      used += metadataTokens;
      omittedBodyCount += 1;
      continue;
    }
    omittedMessageCount += 1;
  }

  return { messages, omittedBodyCount, omittedMessageCount };
}
