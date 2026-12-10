/**
 * OpenAI-compatible vendor capability declarations.
 *
 * This table is the only vendor-specific knowledge in the request path, and it
 * carries just the two fields the host actually consumes:
 *
 * - `reasoningField`: the streaming-delta field that carries native reasoning
 *   (`"none"` for vendors that do not expose it in Chat Completions).
 * - `replayReasoning`: whether stored reasoning may be sent back to the model on
 *   later turns. Only the same reasoning model accepts its own reasoning back.
 *
 * Matching is by URL hostname only (exact or dot-suffix). Model names are
 * deliberately NOT consulted: a proxy endpoint can serve any model name, so name
 * matching both misfires (`openai.com.proxy.example` looking official) and can
 * route a model to the wrong wire contract.
 */

export type ReasoningField = "reasoning_content" | "none";

export interface VendorCapability {
  /** Vendor identifier, used for logging and debugging. */
  readonly vendor: string;
  /** Streaming-delta field that carries native reasoning. */
  readonly reasoningField: ReasoningField;
  /** Whether stored reasoning may be replayed on later turns. */
  readonly replayReasoning: boolean;
  /** Endpoint hostnames; a host matches on equality or as a dot-suffix. */
  readonly hosts: readonly string[];
}

/**
 * Fallback used for unknown hosts: keep the widely-supported
 * `reasoning_content` field and allow replay.
 */
const GENERIC_CAPABILITY: VendorCapability = {
  vendor: "generic",
  reasoningField: "reasoning_content",
  replayReasoning: true,
  hosts: [],
};

/**
 * Declarations are ordered: a specific host must appear before a broader one.
 * Vendors whose behavior equals the generic fallback are listed for
 * documentation only; only `openai-reasoning` and `azure-openai` change wire
 * behavior today.
 */
export const providerVendorCapabilities: Readonly<Record<string, VendorCapability>> = {
  "openai-reasoning": {
    vendor: "openai-reasoning",
    reasoningField: "none",
    replayReasoning: false,
    hosts: ["api.openai.com"],
  },
  "azure-openai": {
    vendor: "azure-openai",
    reasoningField: "none",
    replayReasoning: false,
    hosts: ["openai.azure.com"],
  },
  anthropic: {
    vendor: "anthropic",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["anthropic.com", "claude.ai"],
  },
  gemini: {
    vendor: "gemini",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["googleapis.com"],
  },
  deepseek: {
    vendor: "deepseek",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["deepseek.com"],
  },
  mimo: {
    vendor: "mimo",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["xiaomimimo.com"],
  },
  glm: {
    vendor: "glm",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["bigmodel.cn", "z.ai"],
  },
  kimi: {
    vendor: "kimi",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["moonshot.cn", "moonshot.ai", "kimi.com"],
  },
  qwen: {
    vendor: "qwen",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["aliyuncs.com", "qwen.ai"],
  },
  volcengine: {
    vendor: "volcengine",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["volcengine.com", "volces.com"],
  },
  siliconflow: {
    vendor: "siliconflow",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["siliconflow.cn"],
  },
  "nvidia-nim": {
    vendor: "nvidia-nim",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["nvidia.com"],
  },
  minimax: {
    vendor: "minimax",
    reasoningField: "none",
    replayReasoning: false,
    hosts: ["minimaxi.com", "minimax.chat"],
  },
  mistral: {
    vendor: "mistral",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["mistral.ai"],
  },
  cohere: {
    vendor: "cohere",
    reasoningField: "none",
    replayReasoning: false,
    hosts: ["cohere.ai"],
  },
  perplexity: {
    vendor: "perplexity",
    reasoningField: "reasoning_content",
    replayReasoning: true,
    hosts: ["perplexity.ai"],
  },
  ai21: {
    vendor: "ai21",
    reasoningField: "none",
    replayReasoning: false,
    hosts: ["ai21.ai"],
  },
};

const DECLARATIONS: readonly VendorCapability[] = Object.values(providerVendorCapabilities);

/** Lowercased hostname of an endpoint, or undefined when it cannot be parsed. */
export function endpointHostname(endpoint: string): string | undefined {
  try {
    return new URL(endpoint).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Resolve the capability declaration for an endpoint host. */
export function vendorCapabilityFor(endpoint: string): VendorCapability {
  const host = endpointHostname(endpoint);
  if (!host) return GENERIC_CAPABILITY;
  for (const entry of DECLARATIONS) {
    if (entry.hosts.some((candidate) => host === candidate || host.endsWith(`.${candidate}`))) {
      return entry;
    }
  }
  return GENERIC_CAPABILITY;
}

/** Read a reasoning chunk from a streaming delta according to the declaration. */
export function extractReasoningDelta(
  capability: VendorCapability,
  delta: Record<string, unknown>,
): string | undefined {
  if (capability.reasoningField === "none") return undefined;
  const value = delta[capability.reasoningField];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
