import assert from "node:assert/strict";
import { it } from "vitest";
import type { ProviderChatRequest } from "@nami/agent-contracts";
import { providerMessages } from "../src/agent/openai-compatible-provider.js";
import { createProviderToolNames } from "../src/agent/provider-common.js";
import { extractReasoningDelta, vendorCapabilityFor } from "../src/agent/vendor-adapters.js";

const DELTA = { reasoning_content: "step one" };

it("treats the official OpenAI host as native-reasoning: no field read, no replay", () => {
  const capability = vendorCapabilityFor("https://api.openai.com/v1");
  assert.equal(capability.vendor, "openai-reasoning");
  assert.equal(extractReasoningDelta(capability, DELTA), undefined);
  assert.equal(capability.replayReasoning, false);
});

it("does not mistake a lookalike host for the official one", () => {
  assert.equal(vendorCapabilityFor("https://openai.com.proxy.example/v1").vendor, "generic");
  assert.equal(vendorCapabilityFor("https://api.openai.com.proxy.example/v1").vendor, "generic");
});

it("falls back to generic by host, regardless of the model name", () => {
  // Model names are never consulted: an o3 name on an unknown proxy host is
  // generic (reasoning_content + replay), which is the documented tradeoff.
  const capability = vendorCapabilityFor("https://proxy.internal.example/v1");
  assert.equal(capability.vendor, "generic");
  assert.equal(extractReasoningDelta(capability, DELTA), "step one");
  assert.equal(capability.replayReasoning, true);
});

it("declares deepseek as reasoning_content with replay", () => {
  const capability = vendorCapabilityFor("https://api.deepseek.com/v1");
  assert.equal(capability.vendor, "deepseek");
  assert.equal(extractReasoningDelta(capability, DELTA), "step one");
  assert.equal(capability.replayReasoning, true);
});

it("drives reasoning_content replay from the declaration, not the caller", () => {
  const request = {
    model: "o3",
    messages: [
      { role: "assistant", content: "answer", reasoningContent: "step one" },
      { role: "user", content: "continue" },
    ],
    tools: [],
    allowToolCalls: false,
  } as unknown as ProviderChatRequest;
  const names = createProviderToolNames(["messages.list"]);

  const official = vendorCapabilityFor("https://api.openai.com/v1");
  const officialMessages = providerMessages(request, names, official.replayReasoning) as Array<Record<string, unknown>>;
  assert.ok(!("reasoning_content" in officialMessages[0]!));

  const deepseek = vendorCapabilityFor("https://api.deepseek.com/v1");
  const deepseekMessages = providerMessages(request, names, deepseek.replayReasoning) as Array<Record<string, unknown>>;
  assert.equal(deepseekMessages[0]!.reasoning_content, "step one");
});
