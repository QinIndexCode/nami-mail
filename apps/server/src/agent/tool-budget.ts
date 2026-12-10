import type { AgentAccessLevel, AgentToolDescriptor, ProviderChatMessage } from "@nami/agent-contracts";
import { compressContextHistory, estimateMessagesTokens } from "./context-budget.js";

/**
 * Tool-set budgeting for one provider request.
 *
 * A provider request carries three competing consumers of the window: the
 * conversation, the tool definitions, and the output reserve. When the tool
 * definitions do not fit, refusing the whole run is the wrong trade: the
 * user asked a question, and most tasks still work with the core read tools.
 * This module orders tools by how essential they are and keeps as many as the
 * remaining budget allows.
 */

/**
 * Upper bound for tool definitions in a single provider request. A runaway
 * MCP server can register hundreds of tools; several providers reject or
 * silently truncate past this limit, so it is enforced before ranking.
 */
export const MAX_PROVIDER_TOOLS = 128;

/**
 * Part of the budget reserved for the prompt's "Available tools" name list.
 * Keeping the names in the system prompt is redundant with the definitions but
 * helps the model pick tools; the reserve keeps that list from pushing a
 * request over the window after the definitions were measured.
 */
export const TOOL_NAME_RESERVE_TOKENS = 200;

/**
 * Tools that let the model orient itself before anything else: which accounts
 * exist, which folders exist, and how to read mail. Losing these makes almost
 * every request unanswerable, so they rank ahead of every other tool.
 */
export const CORE_READ_TOOLS: ReadonlySet<string> = new Set([
  "accounts.list",
  "folders.list",
  "messages.list",
  "messages.get",
  "messages.search",
  "messages.batch_get",
  "threads.get",
  "attachments.list",
  "time.now",
]);

/**
 * Which tools this turn may expose to the model, before budget degradation.
 *
 * This is a privacy/consent boundary, not just prompt shaping. When the
 * cloud provider is not authorized to receive mail content, mail-scoped
 * tools and every external MCP tool are hidden (an external tool can return
 * mail or private content). `web.search` is hidden for the same reason: its
 * query can carry mail-derived context. Read-only callers cannot execute
 * draft/write tools, so those are not even listed.
 */
export function visibleToolsForTurn(options: {
  tools: readonly AgentToolDescriptor[];
  agentMode: boolean;
  canUseMailContext: boolean;
  accessLevel: AgentAccessLevel;
  externalToolNames: ReadonlySet<string>;
}): AgentToolDescriptor[] {
  if (!options.agentMode) return [];
  const available = options.canUseMailContext
    ? [...options.tools]
    : options.tools.filter((tool) =>
      tool.accountAccess === "none"
      && tool.name !== "web.search"
      && !options.externalToolNames.has(tool.name));
  return options.accessLevel === "read-only"
    ? available.filter((tool) => tool.executionMode === "read")
    : available;
}

const TIER_CORE_READ = 0;
const TIER_OTHER_READ = 1;
const TIER_DRAFT = 2;
const TIER_WRITE = 3;
const TIER_HIGH_RISK = 4;
const TIER_EXTERNAL = 5;

function tierOf(tool: AgentToolDescriptor, externalToolNames: ReadonlySet<string>): number {
  // External MCP tools go last regardless of their declared mode: they are the
  // least predictable (unknown latency, unknown output size) and the user can
  // usually get the answer from built-in tools.
  if (externalToolNames.has(tool.name)) return TIER_EXTERNAL;
  if (tool.executionMode === "read") {
    return CORE_READ_TOOLS.has(tool.name) ? TIER_CORE_READ : TIER_OTHER_READ;
  }
  if (tool.executionMode === "draft") return TIER_DRAFT;
  if (tool.executionMode === "write") return TIER_WRITE;
  return TIER_HIGH_RISK;
}

/**
 * Order tools by priority: core read → other read → draft → write → high-risk
 * → external MCP. Ties keep a stable, locale-independent name order so the
 * selected set is deterministic across runs.
 */
export function rankToolsForBudget(
  tools: readonly AgentToolDescriptor[],
  externalToolNames: ReadonlySet<string> = new Set(),
): AgentToolDescriptor[] {
  return [...tools].sort((left, right) => {
    const tierDelta = tierOf(left, externalToolNames) - tierOf(right, externalToolNames);
    if (tierDelta !== 0) return tierDelta;
    if (left.name === right.name) return 0;
    return left.name < right.name ? -1 : 1;
  });
}

/**
 * Select the highest-priority tools that fit the budget.
 *
 * An item that does not fit is skipped rather than ending the scan: one
 * oversized schema must not starve every smaller tool behind it. Because the
 * ranked order is fixed, skipping never promotes a lower tier above a higher
 * one that fit.
 */
export function selectToolsWithinBudget(
  tools: readonly AgentToolDescriptor[],
  budgetTokens: number,
  externalToolNames: ReadonlySet<string> = new Set(),
): AgentToolDescriptor[] {
  if (budgetTokens <= 0) return [];
  const ranked = rankToolsForBudget(tools, externalToolNames).slice(0, MAX_PROVIDER_TOOLS);
  const selected: AgentToolDescriptor[] = [];
  let used = 0;
  for (const tool of ranked) {
    const cost = estimateMessagesTokens([], [tool]);
    if (used + cost > budgetTokens) continue;
    selected.push(tool);
    used += cost;
  }
  return selected;
}

export type ToolBudgetPlan = {
  activeTools: AgentToolDescriptor[];
  messages: ProviderChatMessage[];
};

/**
 * Plan one request's tool set against the real message cost.
 *
 * Returns `undefined` only when the conversation itself cannot fit — the sole
 * case that may still end the run. An over-budget tool set degrades instead:
 * each pass may only shrink the set (selection is a subset of the previous
 * one), so the loop converges in at most two passes and cannot oscillate.
 */
export function planToolBudget(options: {
  requestBudget: number;
  visibleTools: readonly AgentToolDescriptor[];
  externalToolNames?: ReadonlySet<string>;
  renderMessages: (toolNames: readonly string[]) => ProviderChatMessage[];
}): ToolBudgetPlan | undefined {
  const { requestBudget, visibleTools, externalToolNames = new Set(), renderMessages } = options;
  // Try the same history compression as a later tool round before rejecting
  // the conversation. Estimate without tool names first, since those can be
  // removed independently when their schemas do not fit.
  const baseMessages = renderMessages([]);
  const needsCompaction = estimateMessagesTokens(baseMessages) > requestBudget;
  const projectForBudget = (projected: ProviderChatMessage[]) => needsCompaction
    ? compressContextHistory(projected, Math.floor(requestBudget * 0.8), requestBudget)
    : projected;
  const baseForBudget = projectForBudget(baseMessages);
  if (estimateMessagesTokens(baseForBudget) > requestBudget) return undefined;
  const renderForBudget = (tools: readonly AgentToolDescriptor[]) => tools.length
    ? projectForBudget(renderMessages(tools.map((tool) => tool.name)))
    : baseForBudget;

  let activeTools = [...visibleTools];
  let messages = renderForBudget(activeTools);
  // Bounded defensively; the subset invariant above always terminates.
  for (let budgetPass = 0; budgetPass <= visibleTools.length + 1; budgetPass += 1) {
    const toolBudget = requestBudget - estimateMessagesTokens(messages) - TOOL_NAME_RESERVE_TOKENS;
    const nextTools = toolBudget <= 0
      ? []
      : selectToolsWithinBudget(activeTools, toolBudget, externalToolNames);
    if (nextTools.length === activeTools.length) break;
    activeTools = nextTools;
    messages = renderForBudget(activeTools);
  }
  return { activeTools, messages };
}
