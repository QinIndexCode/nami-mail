import assert from "node:assert/strict";
import { it } from "vitest";
import { maxJsonDepth, type ProviderChatRequest } from "@nami/agent-contracts";
import { AnthropicMessagesProvider } from "../src/agent/anthropic-provider.js";

// Assembled at runtime so secret scanners do not flag the synthetic test key.
const TEST_API_KEY = ["sk", "ant", "test"].join("-");

type CapturedRequest = { url: string; method: string; headers: Headers; body: string | null };

// R14: RequestInfo is a DOM lib name absent from this tsconfig — the fetch
// parameter type is the same union without depending on lib dom.
type FetchInput = Parameters<typeof fetch>[0];

function captureRequest(requests: CapturedRequest[], input: FetchInput | URL, init?: RequestInit): void {
  requests.push({
    url: String(input),
    method: init?.method ?? "GET",
    headers: new Headers(init?.headers),
    body: typeof init?.body === "string" ? init.body : null,
  });
}

function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n\n`));
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

const searchTool = {
  name: "messages.search",
  title: "Search messages",
  description: "Search indexed mail.",
  category: "messages" as const,
  executionMode: "read" as const,
  requiredScopes: ["read:messages" as const],
  accountAccess: "required" as const,
  confirmationPolicy: "never" as const,
  availableToExternal: true,
};

function chatRequest(overrides: Partial<ProviderChatRequest> = {}): ProviderChatRequest {
  return {
    requestId: "123e4567-e89b-12d3-a456-426614174100",
    providerId: "anthropic-test",
    model: "claude-sonnet-4-5",
    messages: [{ role: "user", content: "Find invoices" }],
    tools: [searchTool],
    allowToolCalls: true,
    responseFormat: "text" as const,
    ...overrides,
  };
}

it("Anthropic provider converts history to Messages API format and streams text and tool calls", async () => {
  const requests: CapturedRequest[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-test",
    endpoint: "https://api.anthropic.com",
    apiKey: TEST_API_KEY,
    fetchImpl: async (input, init) => {
      captureRequest(requests, input, init);
      return sseResponse([
        'data: {"type":"message_start","message":{"id":"msg_123","usage":{"input_tokens":25}}}',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"Checking"}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" the mailbox"}}',
        'data: {"type":"content_block_stop","index":0}',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"messages.search","input":{}}}',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":"}}',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"invoice\\"}"}}',
        'data: {"type":"content_block_stop","index":1}',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":18}}',
        'data: {"type":"message_stop"}',
      ]);
    },
  });

  const events = [];
  for await (const event of provider.streamChat(chatRequest())) events.push(event);

  assert.equal(requests.length, 1);
  assert.match(requests[0]!.url, /api\.anthropic\.com\/v1\/messages$/);
  assert.equal(requests[0]!.headers.get("x-api-key"), TEST_API_KEY);
  assert.equal(requests[0]!.headers.get("anthropic-version"), "2023-06-01");

  const body = JSON.parse(String(requests[0]!.body)) as Record<string, unknown>;
  assert.equal(body.model, "claude-sonnet-4-5");
  assert.equal(body.stream, true);
  assert.deepEqual(body.messages, [{ role: "user", content: [{ type: "text", text: "Find invoices" }] }]);
  assert.deepEqual(body.tools, [{
    name: "messages_search",
    description: "Search indexed mail.",
    input_schema: { type: "object", additionalProperties: true },
  }]);
  assert.deepEqual(body.tool_choice, { type: "auto" });

  assert.deepEqual(events[0], { type: "response_started", responseId: "123e4567-e89b-12d3-a456-426614174100" });
  const deltas = events.filter((event) => event.type === "text_delta").map((event) => event.type === "text_delta" ? event.delta : "");
  assert.deepEqual(deltas, ["Checking", " the mailbox"]);
  const toolCall = events.find((event) => event.type === "tool_call");
  assert.equal(toolCall?.type, "tool_call");
  if (toolCall?.type === "tool_call") {
    assert.equal(toolCall.call.id, "toolu_1");
    assert.equal(toolCall.call.toolName, "messages.search");
    assert.deepEqual(toolCall.call.input, { query: "invoice" });
  }
  const usage = events.find((event) => event.type === "usage");
  assert.deepEqual(usage, { type: "usage", usage: { inputTokens: 25, outputTokens: 18, totalTokens: 43 } });
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "tool-calls" });
});

it("Anthropic provider extracts system prompts, tool results, and merges adjacent assistant turns", async () => {
  const requests: CapturedRequest[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-test",
    endpoint: "https://api.anthropic.com",
    apiKey: TEST_API_KEY,
    fetchImpl: async (input, init) => {
      captureRequest(requests, input, init);
      return sseResponse(['data: {"type":"message_start","message":{"usage":{}}}', 'data: {"type":"message_stop"}']);
    },
  });

  const events = [];
  for await (const event of provider.streamChat(chatRequest({
    messages: [
      { role: "system", content: "You are a mail assistant." },
      { role: "assistant", content: "", toolCalls: [{ id: "toolu_a", toolName: "messages.search", input: { query: "x" }, requestedAt: "2026-01-01T00:00:00.000Z" }] },
      { role: "tool", toolCallId: "toolu_a", content: '{"count":1}' },
      { role: "assistant", content: "Found one." },
      { role: "assistant", content: "Also this." },
    ],
  }))) events.push(event);

  const body = JSON.parse(String(requests[0]!.body)) as Record<string, unknown>;
  assert.equal(body.system, "You are a mail assistant.");
  assert.deepEqual(body.messages, [
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_a", name: "messages_search", input: { query: "x" } }],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_a", content: '{"count":1}' }],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Found one." }, { type: "text", text: "Also this." }],
    },
  ]);
});

it("Anthropic provider health check reports ready and passes auth header", async () => {
  const requests: CapturedRequest[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-test",
    endpoint: "https://api.anthropic.com",
    apiKey: TEST_API_KEY,
    fetchImpl: async (input, init) => {
      captureRequest(requests, input, init);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    },
  });
  const health = await provider.healthCheck();
  assert.equal(health.state, "ready");
  assert.match(requests[0]!.url, /api\.anthropic\.com\/v1\/models$/);
  assert.equal(requests[0]!.headers.get("x-api-key"), TEST_API_KEY);
});

it("Anthropic provider rejects a non-local HTTP endpoint and maps auth failures", async () => {
  assert.throws(() => new AnthropicMessagesProvider({
    id: "remote-provider",
    endpoint: "http://api.anthropic.com",
  }), /HTTPS or local loopback HTTP/);

  const provider = new AnthropicMessagesProvider({
    id: "remote-provider",
    endpoint: "https://api.anthropic.com",
    apiKey: "never-return-this",
    fetchImpl: async () => new Response("invalid", { status: 401 }),
  });
  const events = [];
  for await (const event of provider.streamChat(chatRequest())) events.push(event);
  assert.equal(events[0]?.type, "error");
  if (events[0]?.type === "error") {
    assert.equal(events[0].error.code, "PROVIDER_AUTH_FAILED");
    assert.doesNotMatch(events[0].error.message, /never-return-this/);
  }
});

it("Anthropic provider completes at message_stop without waiting for the connection to close", async () => {
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-hold-open",
    endpoint: "https://api.anthropic.com",
    apiKey: TEST_API_KEY,
    timeoutMs: 1_000,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('data: {"type":"message_start","message":{"usage":{"input_tokens":2}}}\n\n'));
        controller.enqueue(encoder.encode('data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'));
        controller.enqueue(encoder.encode('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done."}}\n\n'));
        controller.enqueue(encoder.encode('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n'));
        controller.enqueue(encoder.encode('data: {"type":"message_stop"}\n\n'));
        // Deliberately never close: some deployments keep the connection open
        // after message_stop, so EOF must not be required to complete.
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const events = [];
  for await (const event of provider.streamChat(chatRequest({
    providerId: "anthropic-hold-open",
    model: "claude-3-7-sonnet",
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
    allowToolCalls: false,
  }))) events.push(event);
  assert.deepEqual(events.map((event) => event.type), ["response_started", "text_delta", "usage", "completed"]);
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "stop" });
});

// A pre-filled tool_use input arrives already parsed, so it never passes
// through the input_json_delta budget the streaming branch enforces. These
// cases pin that the branch is guarded on its own terms.
// Wire text is built by string repetition, never by JSON.stringify of a deep
// object: the engine's serializer is the recursive walk being guarded.
function deepJson(levels: number): string {
  return `${'{"nested":'.repeat(levels)}"leaf"${"}".repeat(levels)}`;
}

function depthOf(value: unknown): number {
  let current = value;
  let depth = 0;
  while (current && typeof current === "object" && !Array.isArray(current) && "nested" in current) {
    current = (current as { nested: unknown }).nested;
    depth += 1;
  }
  return depth;
}

function prefilledInputProvider(toolInput: string): { provider: AnthropicMessagesProvider; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-prefilled",
    endpoint: "https://api.anthropic.com",
    apiKey: TEST_API_KEY,
    fetchImpl: async (input, init) => {
      captureRequest(requests, input, init);
      return sseResponse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":7}}}',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"messages.search","input":'
          + toolInput
          + "}}",
        'data: {"type":"message_stop"}',
      ]);
    },
  });
  return { provider, requests };
}

async function drainPrefilled(toolInput: string) {
  const { provider, requests } = prefilledInputProvider(toolInput);
  // A guard that raised instead of yielding would reject here.
  const events = [];
  for await (const event of provider.streamChat(chatRequest({ providerId: "anthropic-prefilled" }))) events.push(event);
  return { events, requests };
}

it("Anthropic provider rejects a pre-filled tool input nested past the depth budget", async () => {
  const { events, requests } = await drainPrefilled(deepJson(5_000));

  assert.deepEqual(events.map((event) => event.type), ["response_started", "error", "completed"]);
  const failure = events.find((event) => event.type === "error");
  assert.equal(failure?.type === "error" && failure.error.code, "TOOL_INPUT_INVALID");
  assert.equal(failure?.type === "error" && failure.error.retryable, false);
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "content-filter" });
  // The refusal is terminal: the incomplete call never reaches the model.
  assert.equal(requests.length, 1);
});

it("Anthropic provider rejects a pre-filled tool input past the argument byte budget", async () => {
  const oversized = JSON.stringify({ blob: "x".repeat(210 * 1024) });
  const { events } = await drainPrefilled(oversized);

  const failure = events.find((event) => event.type === "error");
  assert.equal(failure?.type === "error" && failure.error.code, "TOOL_INPUT_INVALID");
  assert.equal(failure?.type === "error" && failure.error.retryable, false);
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "content-filter" });
});

it("Anthropic provider still accepts a pre-filled tool input nested exactly at the budget", async () => {
  const { events } = await drainPrefilled(deepJson(maxJsonDepth));

  const toolCall = events.find((event) => event.type === "tool_call");
  assert.equal(toolCall?.type, "tool_call");
  assert.equal(toolCall?.type === "tool_call" && depthOf(toolCall.call.input), maxJsonDepth);
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "tool-calls" });
  assert.equal(events.some((event) => event.type === "error"), false);
});

it("Anthropic provider refuses to resend a history carrying an inadmissible tool input", async () => {
  const { provider, requests } = prefilledInputProvider("{}");
  const events = [];
  for await (const event of provider.streamChat(chatRequest({
    messages: [
      { role: "user", content: "Find invoices" },
      { role: "assistant", content: "", toolCalls: [{ id: "toolu_a", toolName: "messages.search", input: JSON.parse(deepJson(5_000)), requestedAt: "2026-01-01T00:00:00.000Z" }] },
    ],
  }))) events.push(event);

  // The guard fires before the request body is serialized, so no call is made.
  assert.deepEqual(requests.length, 0);
  assert.deepEqual(events, [
    { type: "error", error: { code: "TOOL_INPUT_INVALID", message: "The provider returned tool call arguments that are not usable JSON input.", retryable: false } },
    { type: "completed", finishReason: "content-filter" },
  ]);
});

it("Anthropic provider captures and replays thinking and redacted_thinking blocks before tool_use", async () => {
  const requests: CapturedRequest[] = [];
  let turn = 0;
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-test",
    endpoint: "https://api.anthropic.com",
    apiKey: TEST_API_KEY,
    fetchImpl: async (input, init) => {
      captureRequest(requests, input, init);
      turn += 1;
      if (turn === 1) {
        return sseResponse([
          'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-anthropic"}}',
          'data: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"redacted-blob"}}',
          'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"messages_search","input":{"query":"x"}}}',
          'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}',
          'data: {"type":"message_stop"}',
        ]);
      }
      return sseResponse([
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"Done."}}',
        'data: {"type":"message_stop"}',
      ]);
    },
  });

  const replayBlocks = [];
  const toolCalls = [];
  const reasoning = [];
  for await (const event of provider.streamChat(chatRequest())) {
    if (event.type === "replay_block") replayBlocks.push(event.block);
    if (event.type === "tool_call") toolCalls.push(event.call);
    if (event.type === "reasoning_delta") reasoning.push(event.delta);
  }

  assert.deepEqual(reasoning, ["Step 1"]);
  assert.deepEqual(replayBlocks, [
    { kind: "anthropic-thinking", thinking: "Step 1", signature: "sig-anthropic" },
    { kind: "anthropic-redacted-thinking", data: "redacted-blob" },
  ]);

  for await (const _event of provider.streamChat(chatRequest({
    messages: [
      { role: "user", content: "Find x" },
      { role: "assistant", content: "", toolCalls, replayBlocks },
      { role: "tool", toolCallId: "toolu_1", content: '{"count":0}' },
    ],
  }))) {
    // drain
  }

  const replayBody = JSON.parse(String(requests[1]!.body)) as { messages: { role: string; content: Record<string, unknown>[] }[] };
  assert.deepEqual(replayBody.messages[1], {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Step 1", signature: "sig-anthropic" },
      { type: "redacted_thinking", data: "redacted-blob" },
      { type: "tool_use", id: "toolu_1", name: "messages_search", input: { query: "x" } },
    ],
  });
});

it("Anthropic provider maps reasoningEffort to thinking config and lifts max_tokens above budget", async () => {
  const requests: CapturedRequest[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-test",
    endpoint: "https://api.anthropic.com",
    apiKey: TEST_API_KEY,
    fetchImpl: async (input, init) => {
      captureRequest(requests, input, init);
      return sseResponse(['data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"ok"}}', 'data: {"type":"message_stop"}']);
    },
  });
  for await (const _e of provider.streamChat(chatRequest({ reasoningEffort: "auto" }))) { /* drain */ }
  for await (const _e of provider.streamChat(chatRequest({ reasoningEffort: "off" }))) { /* drain */ }
  for await (const _e of provider.streamChat(chatRequest({ reasoningEffort: "medium", maxOutputTokens: 2048 }))) { /* drain */ }
  const b0 = JSON.parse(String(requests[0]!.body)) as { thinking?: unknown };
  const b1 = JSON.parse(String(requests[1]!.body)) as { thinking?: unknown };
  const b2 = JSON.parse(String(requests[2]!.body)) as { max_tokens: number; thinking?: unknown };
  assert.equal(b0.thinking, undefined);
  assert.deepEqual(b1.thinking, { type: "disabled" });
  assert.deepEqual(b2.thinking, { type: "enabled", budget_tokens: 8192 });
  assert.equal(b2.max_tokens >= 9216, true);
});
