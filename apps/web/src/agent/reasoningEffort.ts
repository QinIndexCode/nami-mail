import type { ReasoningEffort } from "@nami/agent-contracts";

export type ReasoningEffortStop = {
  key: Exclude<ReasoningEffort, "auto">;
  labelKey: string;
  energy: number;
  warn?: boolean;
};

export type ReasoningEffortProfile = {
  supportsAuto: boolean;
  stops: readonly ReasoningEffortStop[];
};

const STORAGE_PREFIX = "nami-mail.agent-reasoning-effort.";

const OPENAI_RESPONSES_PROFILE: ReasoningEffortProfile = {
  supportsAuto: true,
  stops: [
    { key: "minimal", labelKey: "agent.reasoning.level.off", energy: 0.04 },
    { key: "low", labelKey: "agent.reasoning.level.low", energy: 0.28 },
    { key: "medium", labelKey: "agent.reasoning.level.medium", energy: 0.56 },
    { key: "high", labelKey: "agent.reasoning.level.high", energy: 0.80 },
    { key: "xhigh", labelKey: "agent.reasoning.level.xhigh", energy: 1.0, warn: true },
  ],
};

const GEMINI_PROFILE: ReasoningEffortProfile = {
  supportsAuto: true,
  stops: [
    { key: "off", labelKey: "agent.reasoning.level.off", energy: 0.04 },
    { key: "low", labelKey: "agent.reasoning.level.low", energy: 0.34 },
    { key: "medium", labelKey: "agent.reasoning.level.medium", energy: 0.65 },
    { key: "high", labelKey: "agent.reasoning.level.high", energy: 1.0, warn: true },
  ],
};

const ANTHROPIC_PROFILE: ReasoningEffortProfile = {
  supportsAuto: true,
  stops: [
    { key: "off", labelKey: "agent.reasoning.level.off", energy: 0.04 },
    { key: "low", labelKey: "agent.reasoning.level.low", energy: 0.34 },
    { key: "medium", labelKey: "agent.reasoning.level.medium", energy: 0.65 },
    { key: "high", labelKey: "agent.reasoning.level.high", energy: 1.0, warn: true },
  ],
};

const COMPATIBLE_PROFILE: ReasoningEffortProfile = {
  supportsAuto: true,
  stops: [
    { key: "low", labelKey: "agent.reasoning.level.low", energy: 0.30 },
    { key: "medium", labelKey: "agent.reasoning.level.medium", energy: 0.64 },
    { key: "high", labelKey: "agent.reasoning.level.high", energy: 1.0, warn: true },
  ],
};

export function reasoningEffortProfile(kind: string | undefined): ReasoningEffortProfile | null {
  switch (kind) {
    case "openai-responses":
      return OPENAI_RESPONSES_PROFILE;
    case "gemini":
      return GEMINI_PROFILE;
    case "anthropic":
      return ANTHROPIC_PROFILE;
    case "openai-compatible":
    case "custom":
      return COMPATIBLE_PROFILE;
    default:
      return null;
  }
}

export function resolveEffectiveReasoningEffort(
  profile: ReasoningEffortProfile | null,
  value: ReasoningEffort | undefined,
): ReasoningEffort {
  if (!profile) return "auto";
  if (!value || (value === "auto" && profile.supportsAuto)) return "auto";
  if (profile.stops.some((stop) => stop.key === value)) return value;
  return profile.supportsAuto ? "auto" : profile.stops[0]!.key;
}

export function loadReasoningEffort(providerId: string | undefined, profile: ReasoningEffortProfile | null): ReasoningEffort {
  if (!providerId || !profile) return "auto";
  try {
    const raw = globalThis.localStorage?.getItem(`${STORAGE_PREFIX}${providerId}`) as ReasoningEffort | null;
    return resolveEffectiveReasoningEffort(profile, raw ?? undefined);
  } catch {
    return "auto";
  }
}

export function saveReasoningEffort(providerId: string | undefined, effort: ReasoningEffort): void {
  if (!providerId) return;
  try {
    if (effort === "auto") {
      globalThis.localStorage?.removeItem(`${STORAGE_PREFIX}${providerId}`);
    } else {
      globalThis.localStorage?.setItem(`${STORAGE_PREFIX}${providerId}`, effort);
    }
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}
