import assert from "node:assert/strict";
import { it } from "vitest";
import type { AgentToolDescriptor } from "@nami/agent-contracts";
import { estimateMessagesTokens } from "../src/agent/context-budget.js";
import {
  CORE_READ_TOOLS,
  MAX_PROVIDER_TOOLS,
  TOOL_NAME_RESERVE_TOKENS,
  rankToolsForBudget,
  selectToolsWithinBudget,
} from "../src/agent/tool-budget.js";

function tool(
  name: string,
  executionMode: AgentToolDescriptor["executionMode"],
  description = name,
): AgentToolDescriptor {
  const mutating = executionMode === "draft" || executionMode === "write" || executionMode === "high-risk";
  return {
    name,
    title: name,
    description,
    category: "system",
    executionMode,
    requiredScopes: [],
    accountAccess: "none",
    confirmationPolicy: mutating ? "required" : "never",
    ...(mutating ? { confirmationAction: "send-mail" as const } : {}),
    availableToExternal: false,
  };
}

it("caps the provider tool set at 128 definitions", () => {
  assert.equal(MAX_PROVIDER_TOOLS, 128);
  assert.ok(TOOL_NAME_RESERVE_TOKENS > 0);
  // The core read tools must include the mail discovery path: degrading to a
  // set without them leaves the model unable to answer anything.
  for (const name of ["accounts.list", "folders.list", "messages.list", "messages.get", "messages.search", "messages.batch_get", "threads.get", "attachments.list", "time.now"]) {
    assert.ok(CORE_READ_TOOLS.has(name), `${name} must be a core read tool`);
  }

  const tools = Array.from({ length: 130 }, (_, index) => tool(`tool.${String(index).padStart(3, "0")}`, "read"));
  const selected = selectToolsWithinBudget(tools, Number.MAX_SAFE_INTEGER);
  assert.equal(selected.length, MAX_PROVIDER_TOOLS);
  assert.equal(selected[0]!.name, "tool.000");
  assert.equal(selected.at(-1)!.name, "tool.127");
});

it("ranks core reads first, then other reads, drafts, writes, high-risk and external MCP", () => {
  const external = new Set(["mcp.server.tool"]);
  const ranked = rankToolsForBudget([
    tool("mcp.server.tool", "read"),
    tool("messages.send", "high-risk"),
    tool("mail.summarize", "draft"),
    tool("messages.move", "write"),
    tool("contacts.search", "read"),
    tool("messages.list", "read"),
  ], external);
  assert.deepEqual(ranked.map((entry) => entry.name), [
    "messages.list",
    "contacts.search",
    "mail.summarize",
    "messages.move",
    "messages.send",
    "mcp.server.tool",
  ]);
});

it("keeps as many ranked tools as the budget allows", () => {
  // Identical names/descriptions have identical costs, so a budget of exactly
  // two definitions keeps exactly the first two ranked tools.
  const tools = [tool("tool.aa", "read"), tool("tool.bb", "read"), tool("tool.cc", "read")];
  const perTool = estimateMessagesTokens([], [tools[0]!]);
  const selected = selectToolsWithinBudget(tools, perTool * 2);
  assert.deepEqual(selected.map((entry) => entry.name), ["tool.aa", "tool.bb"]);
});

it("does not let one oversized schema starve the smaller tools behind it", () => {
  const oversized = tool("messages.list", "read", "x".repeat(20_000));
  const small = tool("time.now", "read");
  const budget = estimateMessagesTokens([], [small]) + 10;
  const selected = selectToolsWithinBudget([oversized, small], budget);
  assert.deepEqual(selected.map((entry) => entry.name), ["time.now"]);
});

it("returns no tools when the budget is exhausted", () => {
  const tools = [tool("messages.list", "read"), tool("time.now", "read")];
  assert.deepEqual(selectToolsWithinBudget(tools, 0), []);
  assert.deepEqual(selectToolsWithinBudget(tools, -50), []);
});
