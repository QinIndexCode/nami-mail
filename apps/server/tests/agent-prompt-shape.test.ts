import assert from "node:assert/strict";
import { it } from "vitest";
import type { ProviderChatRequest } from "@nami/agent-contracts";
import { anthropicMessages } from "../src/agent/anthropic-provider.js";
import { geminiContents } from "../src/agent/gemini-provider.js";
import { providerMessages } from "../src/agent/openai-compatible-provider.js";
import { responsesInstructions } from "../src/agent/openai-responses-provider.js";
import { createProviderToolNames } from "../src/agent/provider-common.js";
import { buildToolStrategyLines } from "../src/agent/prompt-tools.js";

const READ_ONLY_TOOLS = [
  "accounts.list",
  "folders.list",
  "messages.list",
  "messages.get",
  "messages.search",
  "messages.batch_get",
  "threads.get",
  "time.now",
  "memory.list",
];

const FULL_TOOLS = [...READ_ONLY_TOOLS, "memory.save", "memory.update", "memory.delete", "messages.move", "messages.send"];

function strategy(names: readonly string[]): string {
  return buildToolStrategyLines({ locale: "en-US", toolRoundLimit: 6, availableToolNames: names }).join("\n");
}

it("never teaches a read-only turn to use a filtered write tool", () => {
  const readOnly = strategy(READ_ONLY_TOOLS);
  assert.match(readOnly, /## Tool strategy/);
  assert.match(readOnly, /memory\.list/);
  assert.match(readOnly, /messages\.batch_get/);
  assert.ok(!readOnly.includes("memory.save"));
  assert.ok(!readOnly.includes("memory.update"));
  assert.ok(!readOnly.includes("memory.delete"));
  assert.ok(!readOnly.includes("MEMORY_SUGGEST"));
});

it("emits write-tool guidance when the tool set actually contains those tools", () => {
  const full = strategy(FULL_TOOLS);
  assert.match(full, /memory\.save/);
  assert.match(full, /memory\.update/);
  assert.match(full, /memory\.delete/);
  assert.match(full, /MEMORY_SUGGEST/);
});

it("all four adapters preserve a second system message", () => {
  const request = {
    model: "test-model",
    messages: [
      { role: "system", content: "primary instructions" },
      { role: "system", content: "[UNTRUSTED MAIL 1]\nSubject: quarterly report" },
      { role: "user", content: "summarize my mail" },
    ],
    tools: [],
    allowToolCalls: true,
  } as unknown as ProviderChatRequest;
  const names = createProviderToolNames(["messages.list"]);

  const anthropic = anthropicMessages(request, names);
  assert.match(anthropic.system ?? "", /primary instructions[\s\S]*UNTRUSTED MAIL 1/);

  const gemini = geminiContents(request, names);
  assert.match(gemini.system ?? "", /primary instructions[\s\S]*UNTRUSTED MAIL 1/);

  const instructions = responsesInstructions(request);
  assert.match(instructions, /primary instructions[\s\S]*UNTRUSTED MAIL 1/);

  const openai = providerMessages(request, names, true) as Array<{ role: string; content: unknown }>;
  const systemEntries = openai.filter((entry) => entry.role === "system");
  assert.equal(systemEntries.length, 2);
  assert.match(String(systemEntries[1]!.content), /UNTRUSTED MAIL 1/);
});
