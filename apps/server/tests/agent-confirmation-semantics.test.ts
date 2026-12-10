import assert from "node:assert/strict";
import { it } from "vitest";
import { z } from "zod";
import type { AgentToolDescriptor, ToolCall } from "@nami/agent-contracts";
import { createToolRegistry, type AgentTool } from "@nami/agent-core";
import { AgentConfirmationLifecycle } from "../src/agent/confirmation-lifecycle.js";

function tool(overrides: Partial<AgentToolDescriptor>): AgentTool {
  return {
    descriptor: {
      name: "mail.send",
      title: "Send mail",
      description: "Sends prepared mail.",
      category: "mail",
      executionMode: "high-risk",
      requiredScopes: ["send:mail"],
      accountAccess: "required",
      confirmationPolicy: "required",
      confirmationAction: "send-mail",
      availableToExternal: false,
      ...overrides,
    },
    inputSchema: z.object({ accountId: z.string().min(1) }).strict(),
    outputSchema: z.object({ delivered: z.boolean() }).strict(),
    resolveAccountIds: (input) => [(input as { accountId: string }).accountId],
    confirmationPreview: () => ({ title: "Send mail", summary: "One recipient will receive this message." }),
    async execute() {
      return { ok: true, value: { delivered: true } };
    },
  };
}

function lifecycleFor(entry: AgentTool): AgentConfirmationLifecycle {
  return new AgentConfirmationLifecycle({
    confirmationStore: {} as never,
    desktopConfirmation: { capability: null },
    tools: createToolRegistry([entry]),
    isRunControllerActive: () => true,
  });
}

const call = { id: "call_1", toolName: "mail.send", input: { accountId: "account_1" } } as ToolCall;

it("pre-seeds a payload for a high-risk tool whose policy alone would not confirm", () => {
  const lifecycle = lifecycleFor(tool({ confirmationPolicy: "never", executionMode: "high-risk" }));
  lifecycle.prepareConfirmationPayload(call, "request_1", ["account_1"]);
  assert.equal(lifecycle.confirmationPayloadHash(call).length, 64);
});

it("pre-seeds nothing for a tool that can never confirm", () => {
  const lifecycle = lifecycleFor(tool({ executionMode: "read", confirmationPolicy: "never", confirmationAction: undefined }));
  lifecycle.prepareConfirmationPayload(call, "request_1", ["account_1"]);
  assert.throws(() => lifecycle.confirmationPayloadHash(call), /Confirmation payload scope is unavailable/);
});
