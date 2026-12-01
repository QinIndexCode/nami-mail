import type { AgentToolDescriptor, ProviderChatMessage } from "@nami/agent-contracts";

/**
 * Heuristic token estimation and context budget management for Agent runs.
 * Supports token estimation (CJK & Latin aware), tool output pruning,
 * and conversational history compaction.
 */

const CJK_REGEX = /[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]/g;

/**
 * Last-resort budget when neither the stored configuration nor the provider
 * capability reports a window. These are deliberately conservative: an
 * unconfigured OpenAI-compatible gateway still defaults to 32k, and 4k of
 * output keeps enough room for a full tool loop without starving the prompt.
 */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 32_768;
export const DEFAULT_MAX_OUTPUT_TOKENS = 4_096;

export type ContextBudgetCapability = {
  contextWindow?: number;
  maxOutputTokens?: number;
};

export type ContextBudgetInput = {
  configuredContextWindow?: number;
  configuredMaxOutputTokens?: number;
  capability?: ContextBudgetCapability;
};

/**
 * Resolve the request budget from configuration ∪ capability.
 *
 * Priority is configured → provider capability → repository fallback. Keeping
 * the provider's own `getCapabilities()` in the chain means a model whose
 * window was never entered in settings still gets its real window instead of
 * the old hardcoded 8_192. A provider that cannot report a capability simply
 * returns `undefined` and falls through to the fallback.
 *
 * When the output allowance is not smaller than the window (nonsensical
 * settings such as 8_192 / 8_192), it is converged to a quarter of the window
 * so the prompt always keeps at least three quarters of the budget.
 */
export function resolveContextBudget(input: ContextBudgetInput = {}): {
  contextWindow: number;
  maxOutputTokens: number;
} {
  const contextWindow = positiveOrUndefined(input.configuredContextWindow)
    ?? positiveOrUndefined(input.capability?.contextWindow)
    ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const requestedOutput = positiveOrUndefined(input.configuredMaxOutputTokens)
    ?? positiveOrUndefined(input.capability?.maxOutputTokens)
    ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const maxOutputTokens = contextWindow <= requestedOutput
    ? Math.max(256, Math.floor(contextWindow / 4))
    : requestedOutput;
  return { contextWindow, maxOutputTokens };
}

function positiveOrUndefined(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Fast, conservative token estimator.
 * CJK characters typically consume ~1.2 to 1.5 tokens each in modern tokenizers.
 * Latin/alphanumeric characters typically consume ~1 token per 3.5 to 4 characters.
 */
export function estimateTokens(data: unknown): number {
  if (data === null || data === undefined) return 0;
  if (typeof data === "number" || typeof data === "boolean") return 1;

  let str: string;
  if (typeof data === "string") {
    str = data;
  } else {
    try {
      str = JSON.stringify(data);
    } catch {
      str = String(data);
    }
  }

  if (!str) return 0;

  const cjkMatches = str.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = str.length - cjkCount;

  const cjkTokens = cjkCount * 1.35;
  const nonCjkTokens = nonCjkCount / 3.8;

  return Math.ceil(cjkTokens + nonCjkTokens);
}

/**
 * Estimate the total tokens of all provider chat messages and available tools.
 */
export function estimateMessagesTokens(
  messages: readonly ProviderChatMessage[],
  tools?: readonly AgentToolDescriptor[],
): number {
  let total = 0;

  for (const message of messages) {
    // Role & message framing overhead (~4 tokens)
    total += 4;

    if (message.content) {
      if (typeof message.content === "string") {
        total += estimateTokens(message.content);
      } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === "text") {
            total += estimateTokens(part.text);
          } else {
            total += 1000;
          }
        }
      }
    }

    if (message.reasoningContent) {
      total += estimateTokens(message.reasoningContent);
    }

    if (message.name) {
      total += estimateTokens(message.name);
    }

    if (message.toolCallId) {
      total += estimateTokens(message.toolCallId);
    }

    if (Array.isArray(message.toolCalls)) {
      for (const call of message.toolCalls) {
        total += 6; // framing
        total += estimateTokens(call.id);
        total += estimateTokens(call.toolName);
        total += estimateTokens(call.input);
      }
    }
  }

  if (Array.isArray(tools) && tools.length > 0) {
    for (const tool of tools) {
      total += 8; // definition framing
      total += estimateTokens(tool.name);
      total += estimateTokens(tool.title);
      total += estimateTokens(tool.description);
      // The contract field is parametersSchema (R06b): a large tool schema
      // must count against the context budget or the request can silently
      // exceed the model's window.
      const schema = tool.parametersSchema;
      if (schema) {
        total += estimateTokens(schema);
      }
    }
  }

  return total;
}

/**
 * Check if the current context is approaching the configured token limit.
 */
export function isApproachingContextLimit(
  messages: readonly ProviderChatMessage[],
  contextWindow: number,
  maxOutputTokens: number,
  thresholdRatio = 0.75,
  tools?: readonly AgentToolDescriptor[],
): {
  approaching: boolean;
  currentTokens: number;
  availableBudget: number;
  ratio: number;
} {
  const availableBudget = Math.max(1_000, contextWindow - maxOutputTokens);
  const currentTokens = estimateMessagesTokens(messages, tools);
  const ratio = currentTokens / availableBudget;

  return {
    approaching: ratio >= thresholdRatio,
    currentTokens,
    availableBudget,
    ratio,
  };
}

const TRUNCATION_MARKER = "\n\n... [已剪枝: 原始输出过长，已截断省略中间部分以控制上下文预算] ...\n\n";

/**
 * Truncate one text value to a token budget, keeping the head (70%) and the
 * tail (15%) around a localized marker. The head keeps the shape of the
 * payload readable; the tail keeps closing brackets/summary fields. The
 * remaining 15% is absorbed by the marker and tokenizer slack.
 */
export function truncateToTokens(text: string, budgetTokens: number): string {
  if (budgetTokens <= 0) return "";
  if (estimateTokens(text) <= budgetTokens) return text;
  // The marker itself costs tokens; subtract it first so the total stays
  // within budget instead of overshooting by the marker on every truncation.
  const contentBudget = Math.max(1, budgetTokens - estimateTokens(TRUNCATION_MARKER));
  const targetChars = Math.max(24, Math.floor(contentBudget * 2.8));
  const headChars = Math.floor(targetChars * 0.7);
  const tailChars = Math.floor(targetChars * 0.15);
  const head = text.slice(0, headChars);
  const tail = tailChars > 0 ? text.slice(-tailChars) : "";
  return `${head}${TRUNCATION_MARKER}${tail}`;
}

/**
 * Prune a single tool's output to prevent exploding the context window.
 * Retains essential structures and summaries while truncating giant payloads.
 */
export function pruneToolOutput(output: unknown, maxTokens = 1_500): unknown {
  const currentTokens = estimateTokens(output);
  if (currentTokens <= maxTokens) return output;

  if (typeof output === "string") {
    return truncateToTokens(output, maxTokens);
  }

  if (Array.isArray(output)) {
    const prunedItems: unknown[] = [];
    let accumulatedTokens = 0;
    const perItemBudget = Math.max(100, Math.floor(maxTokens / Math.min(output.length, 5)));

    for (let i = 0; i < output.length; i++) {
      const item = output[i];
      const itemPruned = pruneToolOutput(item, perItemBudget);
      const itemTokens = estimateTokens(itemPruned);

      if (accumulatedTokens + itemTokens > maxTokens - 80 && prunedItems.length > 0) {
        prunedItems.push({
          _pruned: true,
          omittedCount: output.length - i,
          note: `已剪枝: 原始结果共 ${output.length} 项，已省略后续 ${output.length - i} 项以控制上下文预算。`,
        });
        break;
      }

      prunedItems.push(itemPruned);
      accumulatedTokens += itemTokens;
    }

    return prunedItems;
  }

  if (output && typeof output === "object") {
    const record = output as Record<string, unknown>;
    const copy: Record<string, unknown> = {};

    // Common array fields in mail/search tool outputs
    for (const [key, value] of Object.entries(record)) {
      if (Array.isArray(value)) {
        copy[key] = pruneToolOutput(value, Math.floor(maxTokens * 0.7));
      } else if (typeof value === "string" && value.length > 800) {
        copy[key] = pruneToolOutput(value, Math.floor(maxTokens * 0.3));
      } else if (value && typeof value === "object") {
        copy[key] = pruneToolOutput(value, Math.floor(maxTokens * 0.4));
      } else {
        copy[key] = value;
      }
    }

    if (estimateTokens(copy) > maxTokens) {
      // If still too large, stringify and truncate
      try {
        const serialized = JSON.stringify(copy);
        return pruneToolOutput(serialized, maxTokens);
      } catch {
        return copy;
      }
    }

    return copy;
  }

  return output;
}

export type ShrinkToolOutputResult = {
  /** The pruned value, still a valid JSON shape (never a sliced string). */
  value: unknown;
  /** True when the structure changed (items omitted or fields shrunk). */
  pruned: boolean;
  /** True when at least one text value was truncated. */
  truncated: boolean;
};

/**
 * Short strings are treated as structural scalars: booleans, numbers, null and
 * short labels must survive pruning so callers can still read metadata such as
 * `truncated` or `omittedBodyCount` from a heavily pruned result.
 */
const PRESERVED_SCALAR_TOKEN_LIMIT = 40;

function isPreservedScalar(value: unknown): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "number") return true;
  return typeof value === "string" && estimateTokens(value) <= PRESERVED_SCALAR_TOKEN_LIMIT;
}

/**
 * Structural tool-output pruner: prune structure first, truncate text last.
 *
 * Arrays keep whole items and append a `{_pruned, omittedCount}` marker for
 * the ones they drop; objects are walked field by field (never serialized and
 * sliced as a whole, which used to cut JSON in half and lose top-level
 * metadata); only long text values are truncated. The result is always a
 * valid JSON value, so `strict()` output schemas still parse it.
 */
export function shrinkToolOutput(output: unknown, budgetTokens = 1_500): ShrinkToolOutputResult {
  if (estimateTokens(output) <= budgetTokens) {
    return { value: output, pruned: false, truncated: false };
  }
  return shrinkValue(output, budgetTokens);
}

function shrinkValue(value: unknown, budgetTokens: number): ShrinkToolOutputResult {
  if (typeof value === "string") {
    if (estimateTokens(value) <= budgetTokens) return { value, pruned: false, truncated: false };
    return { value: truncateToTokens(value, budgetTokens), pruned: false, truncated: true };
  }
  if (Array.isArray(value)) return shrinkArray(value, budgetTokens);
  if (value && typeof value === "object") return shrinkObject(value as Record<string, unknown>, budgetTokens);
  return { value, pruned: false, truncated: false };
}

function shrinkArray(items: readonly unknown[], budgetTokens: number): ShrinkToolOutputResult {
  // Reserve room for the omission marker before deciding how many whole items
  // fit, so the marker itself never pushes the result past the budget.
  const reserve = estimateTokens({ _pruned: true, omittedCount: items.length }) + 8;
  const kept: unknown[] = [];
  let used = 8;
  const truncated = false;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const itemTokens = estimateTokens(item);
    if (used + itemTokens <= budgetTokens - reserve) {
      kept.push(item);
      used += itemTokens;
      continue;
    }
    if (kept.length === 0) {
      // One item alone still exceeds the budget: shrink it in place rather
      // than dropping the whole array (the caller always gets one result).
      const shrunk = shrinkValue(item, Math.max(32, budgetTokens - reserve));
      kept.push(shrunk.value);
      if (index + 1 < items.length) {
        kept.push({ _pruned: true, omittedCount: items.length - index - 1 });
      }
      return { value: kept, pruned: true, truncated: truncated || shrunk.truncated };
    }
    kept.push({ _pruned: true, omittedCount: items.length - index });
    return { value: kept, pruned: true, truncated };
  }

  return { value: kept, pruned: false, truncated };
}

function shrinkObject(record: Record<string, unknown>, budgetTokens: number): ShrinkToolOutputResult {
  const entries = Object.entries(record);
  const kept: Record<string, unknown> = {};
  let used = 8; // braces + framing
  let pruned = false;
  let truncated = false;

  // Pass 1: structural scalars first, so metadata cannot be squeezed out.
  const shrinkable: Array<[string, unknown]> = [];
  for (const [key, value] of entries) {
    if (isPreservedScalar(value)) {
      kept[key] = value;
      used += estimateTokens(key) + estimateTokens(value);
    } else {
      shrinkable.push([key, value]);
    }
  }

  // Pass 2: split the remaining budget evenly among the shrinkable fields; the
  // share is recomputed after each field so an early huge field cannot starve
  // the ones after it. Each nested value enforces its own budget.
  for (let index = 0; index < shrinkable.length; index += 1) {
    const [key, value] = shrinkable[index]!;
    const remainingFields = shrinkable.length - index;
    const allowance = Math.max(40, Math.floor((budgetTokens - used) / Math.max(1, remainingFields)));
    const shrunk = shrinkValue(value, allowance);
    kept[key] = shrunk.value;
    pruned = pruned || shrunk.pruned;
    truncated = truncated || shrunk.truncated;
    used += estimateTokens(key) + estimateTokens(shrunk.value);
  }

  // Preserve the original key order for a stable, diff-friendly payload.
  const ordered: Record<string, unknown> = {};
  for (const [key] of entries) ordered[key] = kept[key];
  return { value: ordered, pruned: pruned || used > budgetTokens, truncated };
}

/**
 * Automatically compress conversation history when approaching token budgets.
 *
 * The transcript is partitioned into turns: every real user message starts a
 * new turn, and everything up to the next user message belongs to it
 * (assistant tool-call declarations, their tool results, interim assistant
 * text). The partition is the protocol boundary — an assistant message that
 * declares tool calls and the tool results answering it must always move,
 * prune, or collapse TOGETHER, or the provider rejects the request for a
 * tool result with no declaration behind it.
 *
 * 1. Preserves the system message.
 * 2. Preserves the latest (current) turn wholesale — the ongoing tool loop.
 * 3. Prunes older turns' tool-result contents first (role and toolCallId are
 *    kept, so the declaration/result pairing stays closed).
 * 4. If still exceeding budget, collapses the OLDEST WHOLE TURNS into a
 *    summary user message — never a message range that could cut a turn in
 *    half. The current turn is collapsed only as a last resort, and even
 *    then only by pruning large tool-result contents (structure preserved).
 */
export function compressContextHistory(
  messages: readonly ProviderChatMessage[],
  targetBudgetTokens: number,
): ProviderChatMessage[] {
  if (messages.length <= 3) return [...messages];
  if (estimateMessagesTokens(messages) <= targetBudgetTokens) return [...messages];

  const system: ProviderChatMessage[] = [];
  const turns: ProviderChatMessage[][] = [];
  for (const message of messages) {
    if (system.length === 0 && turns.length === 0 && message.role === "system") {
      system.push({ ...message });
      continue;
    }
    if (message.role === "user") {
      turns.push([{ ...message }]);
      continue;
    }
    if (turns.length > 0) turns[turns.length - 1]!.push({ ...message });
    else system.push({ ...message });
  }
  if (turns.length === 0) return [...messages];

  const pruneToolResultContent = (message: ProviderChatMessage): void => {
    if (message.role === "tool" && typeof message.content === "string" && estimateTokens(message.content) > 150) {
      message.content = "[此前工具调用已完成，详细输出已折叠以节约上下文预算]";
    }
  };
  const assemble = (): ProviderChatMessage[] => [...system, ...turns.flat()];
  const fits = (): boolean => estimateMessagesTokens(assemble()) <= targetBudgetTokens;

  // Phase 1: prune large tool-result contents in OLDER turns only. The
  // current turn is the ongoing tool loop — its results are what the model
  // is actively working with.
  for (const turn of turns.slice(0, -1)) {
    for (const message of turn) pruneToolResultContent(message);
  }
  if (fits()) return assemble();

  // Phase 2: collapse the oldest whole turns into one summary user message.
  // Each collapse consumes entire turns, so no assistant declaration can be
  // separated from its results. The collapse stays bounded at ~4 messages —
  // the previous single-shot behavior — so the amount of retained history
  // does not shrink just because the partition is coarser.
  if (turns.length > 1) {
    let summarizedTurns = 0;
    let summarizedMessages = 0;
    const snippets: string[] = [];
    while (turns.length > 1 && !fits()) {
      const nextTurn = turns[0]!;
      if (summarizedMessages > 0 && summarizedMessages + nextTurn.length > 4) break;
      const oldest = turns.shift()!;
      summarizedTurns += 1;
      summarizedMessages += oldest.length;
      for (const message of oldest) {
        const textContent = typeof message.content === "string"
          ? message.content
          : (Array.isArray(message.content) ? (message.content.find((p) => p.type === "text") as { text: string } | undefined)?.text || "" : "");
        const preview = (textContent || "").replace(/\s+/g, " ").slice(0, 80);
        snippets.push(`${message.role === "user" ? "用户" : message.role === "assistant" ? "助手" : "工具"}: ${preview}`);
      }
    }
    const summaryMessage: ProviderChatMessage = {
      role: "user",
      content: `[早期多轮对话上下文已折叠摘要: 共 ${summarizedTurns} 轮互动、${summarizedMessages} 条消息。${snippets.join("; ")}]`,
    };
    turns.unshift([summaryMessage]);
    if (fits()) return assemble();
  }

  // Last resort: only the current turn remains and it alone exceeds the
  // budget. Prune its large tool-result contents — the role/toolCallId
  // structure stays intact, so the request remains protocol-valid; the model
  // just loses older detail.
  for (const turn of turns) {
    for (const message of turn) pruneToolResultContent(message);
  }
  return assemble();
}
