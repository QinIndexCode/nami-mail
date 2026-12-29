// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from "vitest";
import {
  loadReasoningEffort,
  reasoningEffortProfile,
  resolveEffectiveReasoningEffort,
  saveReasoningEffort,
} from "./reasoningEffort";

describe("reasoningEffort profiles and persistence", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("maps each provider kind to its expected stop count and auto support", () => {
    expect(reasoningEffortProfile("openai-responses")?.stops.map((s) => s.key)).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
    expect(reasoningEffortProfile("gemini")?.stops.map((s) => s.key)).toEqual(["off", "low", "medium", "high"]);
    expect(reasoningEffortProfile("anthropic")?.stops.map((s) => s.key)).toEqual(["off", "low", "medium", "high"]);
    expect(reasoningEffortProfile("openai-compatible")?.stops.map((s) => s.key)).toEqual(["low", "medium", "high"]);
    expect(reasoningEffortProfile("custom")?.stops.map((s) => s.key)).toEqual(["low", "medium", "high"]);
    expect(reasoningEffortProfile("ollama")).toBeNull();
    expect(reasoningEffortProfile("chatgpt-plan")).toBeNull();
    expect(reasoningEffortProfile(undefined)).toBeNull();
  });

  it("defaults to auto and falls back when a saved value is unsupported by the profile", () => {
    const gemini = reasoningEffortProfile("gemini");
    expect(resolveEffectiveReasoningEffort(gemini, undefined)).toBe("auto");
    expect(resolveEffectiveReasoningEffort(gemini, "xhigh")).toBe("auto");
    expect(resolveEffectiveReasoningEffort(gemini, "high")).toBe("high");
    expect(resolveEffectiveReasoningEffort(null, "high")).toBe("auto");
  });

  it("persists per-provider overrides and clears storage on auto", () => {
    const openai = reasoningEffortProfile("openai-responses");
    saveReasoningEffort("prov-1", "xhigh");
    expect(loadReasoningEffort("prov-1", openai)).toBe("xhigh");
    saveReasoningEffort("prov-1", "auto");
    expect(loadReasoningEffort("prov-1", openai)).toBe("auto");
    expect(window.localStorage.getItem("nami-mail.agent-reasoning-effort.prov-1")).toBeNull();
  });
});
