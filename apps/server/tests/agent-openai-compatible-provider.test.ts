import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { it, vi } from "vitest";
import { maxJsonDepth, type ProviderChatRequest } from "@nami/agent-contracts";
import { OpenAiCompatibleProvider } from "../src/agent/openai-compatible-provider.js";

function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n\n`));
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function listenOnLoopback(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host: "127.0.0.1", port: 0 });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

it("OpenAI compatible provider streams text, usage, and a validated tool call", async () => {
  const requests: Request[] = [];
  const provider = new OpenAiCompatibleProvider({
    id: "local-ollama",
    kind: "ollama",
    endpoint: "http://127.0.0.1:11434/v1",
    fetchImpl: async (input) => {
      requests.push(new Request(input));
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Found "}}]}',
        'data: {"choices":[{"delta":{"content":"one message"}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"messages.search","arguments":"{\\"query\\":\\"invoice"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"}"}}]},"finish_reason":"tool_calls"}]}',
        'data: {"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20},"choices":[]}',
        "data: [DONE]",
      ]);
    },
  });

  const events = [];
  for await (const event of provider.streamChat({
    requestId: "123e4567-e89b-12d3-a456-426614174000",
    providerId: "local-ollama",
    model: "qwen3:8b",
    messages: [{ role: "user", content: "Find an invoice" }],
    tools: [{
      name: "messages.search",
      title: "Search messages",
      description: "Search indexed mail.",
      category: "messages",
      executionMode: "read",
      requiredScopes: ["read:messages"],
      accountAccess: "required",
      confirmationPolicy: "never",
      availableToExternal: true,
    }],
    allowToolCalls: true,
    responseFormat: "text",
  })) events.push(event);

  assert.equal(requests.length, 1);
  assert.match(requests[0]!.url, /127\.0\.0\.1:11434\/v1\/chat\/completions$/);
  assert.deepEqual(events.filter((event) => event.type === "text_delta").map((event) => event.type === "text_delta" ? event.delta : ""), ["Found ", "one message"]);
  assert.deepEqual(events.find((event) => event.type === "tool_call"), {
    type: "tool_call",
    call: {
      id: "call-1",
      toolName: "messages.search",
      input: { query: "invoice" },
      requestedAt: (events.find((event) => event.type === "tool_call") as { call: { requestedAt: string } }).call.requestedAt,
    },
  });
  assert.deepEqual(events.find((event) => event.type === "usage"), {
    type: "usage",
    usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
  });
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "tool-calls" });
});

it("OpenAI compatible provider rejects a non-local HTTP endpoint", () => {
  assert.throws(() => new OpenAiCompatibleProvider({
    id: "remote-provider",
    kind: "openai-compatible",
    endpoint: "http://example.com/v1",
  }), /HTTPS or local loopback HTTP/);
});

it("OpenAI compatible provider refuses redirects without forwarding health or mail requests", async () => {
  for (const status of [301, 302, 307, 308]) {
    const redirectedRequests: Array<{ method: string; body: string }> = [];
    const server = createServer((request, response) => {
      if (request.url === "/v1/models" || request.url === "/v1/chat/completions") {
        response.writeHead(status, { location: "/redirect-target" });
        response.end();
        return;
      }
      if (request.url === "/redirect-target") {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => { body += chunk; });
        request.on("end", () => {
          redirectedRequests.push({ method: request.method ?? "", body });
          response.end("unexpected redirect target request");
        });
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    await listenOnLoopback(server);
    const address = server.address() as AddressInfo;
    const provider = new OpenAiCompatibleProvider({
      id: `redirect-${status}`,
      kind: "ollama",
      endpoint: `http://127.0.0.1:${address.port}/v1`,
      timeoutMs: 5_000,
    });
    try {
      const health = await provider.healthCheck();
      assert.equal(health.state, "unavailable", `HTTP ${status} must not be accepted for provider health`);

      const events = [];
      for await (const event of provider.streamChat({
        requestId: "123e4567-e89b-12d3-a456-426614174003",
        providerId: `redirect-${status}`,
        model: "test-model",
        messages: [{ role: "user", content: "MAIL_BODY_CANARY" }],
        tools: [],
        allowToolCalls: false,
        responseFormat: "text",
      })) events.push(event);

      assert.equal(events[0]?.type, "error", `HTTP ${status} redirect must fail the chat request`);
      assert.deepEqual(redirectedRequests, [], `HTTP ${status} redirect must not receive health or mail data`);
    } finally {
      await closeServer(server);
    }
  }
});

it("OpenAI compatible provider maps provider authentication errors without exposing credentials", async () => {
  const provider = new OpenAiCompatibleProvider({
    id: "remote-provider",
    kind: "openai-compatible",
    endpoint: "https://api.example.test/v1",
    apiKey: "never-return-this",
    fetchImpl: async () => new Response("invalid", { status: 401 }),
  });
  const events = [];
  for await (const event of provider.streamChat({
    requestId: "123e4567-e89b-12d3-a456-426614174001",
    providerId: "remote-provider",
    model: "gpt-test",
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
    allowToolCalls: false,
    responseFormat: "text",
  })) events.push(event);
  assert.equal(events[0]?.type, "error");
  if (events[0]?.type === "error") {
    assert.equal(events[0].error.code, "PROVIDER_AUTH_FAILED");
    assert.doesNotMatch(events[0].error.message, /never-return-this/);
  }
});

it("OpenAI compatible provider times out an idle SSE response body", async () => {
  vi.useFakeTimers();
  try {
    let fetchSignal: AbortSignal | undefined;
    const provider = new OpenAiCompatibleProvider({
      id: "idle-provider",
      kind: "openai-compatible",
      endpoint: "https://api.example.test/v1",
      timeoutMs: 1_000,
      fetchImpl: async (_input, init) => {
        fetchSignal = init?.signal ?? undefined;
        return new Response(new ReadableStream({
          start() {
            // This intentionally never writes or closes. A provider can send
            // headers and then stall, so the body must share the request TTL.
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    const collect = async () => {
      const events = [];
      for await (const event of provider.streamChat({
        requestId: "123e4567-e89b-12d3-a456-426614174002",
        providerId: "idle-provider",
        model: "gpt-test",
        messages: [{ role: "user", content: "Hello" }],
        tools: [],
        allowToolCalls: false,
        responseFormat: "text",
      })) events.push(event);
      return events;
    };

    const eventsPromise = collect();
    await vi.advanceTimersByTimeAsync(1_000);
    const events = await eventsPromise;
    assert.equal(fetchSignal?.aborted, true);
    assert.equal(events[0]?.type, "response_started");
    assert.equal(events[1]?.type, "error");
    if (events[1]?.type === "error") assert.equal(events[1].error.code, "PROVIDER_TIMEOUT");
    assert.deepEqual(events.at(-1), { type: "completed", finishReason: "content-filter" });
  } finally {
    vi.useRealTimers();
  }
});

it("OpenAI compatible provider extracts XML-style inline tool calls split across chunks", async () => {
  const provider = new OpenAiCompatibleProvider({
    id: "inline-xml",
    kind: "openai-compatible",
    endpoint: "https://api.example.test/v1",
    fetchImpl: async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"Looking for it. <tool_call><function=messages.search><parameter={\\"query\\":\\"inv"}}]}',
      'data: {"choices":[{"delta":{"content":"oice\\"}</parameter></function></tool_call>"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]",
    ]),
  });

  const events = [];
  for await (const event of provider.streamChat({
    requestId: "123e4567-e89b-12d3-a456-426614174004",
    providerId: "inline-xml",
    model: "test-model",
    messages: [{ role: "user", content: "Find an invoice" }],
    tools: [{
      name: "messages.search",
      title: "Search messages",
      description: "Search indexed mail.",
      category: "messages",
      executionMode: "read",
      requiredScopes: ["read:messages"],
      accountAccess: "required",
      confirmationPolicy: "never",
      availableToExternal: true,
    }],
    allowToolCalls: true,
    responseFormat: "text",
  })) events.push(event);

  const deltas = events.filter((event) => event.type === "text_delta").map((event) => event.type === "text_delta" ? event.delta : "");
  assert.deepEqual(deltas, ["Looking for it. "]);
  const toolCall = events.find((event) => event.type === "tool_call");
  assert.equal(toolCall?.type, "tool_call");
  if (toolCall?.type === "tool_call") {
    assert.equal(toolCall.call.toolName, "messages.search");
    assert.deepEqual(toolCall.call.input, { query: "invoice" });
  }
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "tool-calls" });
});

it("OpenAI compatible provider extracts JSON-style inline tool calls split across chunks", async () => {
  const provider = new OpenAiCompatibleProvider({
    id: "inline-json",
    kind: "openai-compatible",
    endpoint: "https://api.example.test/v1",
    fetchImpl: async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"Let me check. {\\"action\\":\\"messages.search\\",\\"action_input\\":{\\"quer"}}]}',
      'data: {"choices":[{"delta":{"content":"y\\":\\"invoice\\"}}"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]",
    ]),
  });

  const events = [];
  for await (const event of provider.streamChat({
    requestId: "123e4567-e89b-12d3-a456-426614174005",
    providerId: "inline-json",
    model: "test-model",
    messages: [{ role: "user", content: "Find an invoice" }],
    tools: [{
      name: "messages.search",
      title: "Search messages",
      description: "Search indexed mail.",
      category: "messages",
      executionMode: "read",
      requiredScopes: ["read:messages"],
      accountAccess: "required",
      confirmationPolicy: "never",
      availableToExternal: true,
    }],
    allowToolCalls: true,
    responseFormat: "text",
  })) events.push(event);

  const deltas = events.filter((event) => event.type === "text_delta").map((event) => event.type === "text_delta" ? event.delta : "");
  assert.deepEqual(deltas, ["Let me check. "]);
  const toolCall = events.find((event) => event.type === "tool_call");
  assert.equal(toolCall?.type, "tool_call");
  if (toolCall?.type === "tool_call") {
    assert.equal(toolCall.call.toolName, "messages.search");
    assert.deepEqual(toolCall.call.input, { query: "invoice" });
  }
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "tool-calls" });
});

// R01 recheck: native tool_calls must honor the same allowToolCalls gate as
// inline extraction — a chat/auxiliary request (tools=[], allowToolCalls
// false) must never surface a tool_call event, even when a non-compliant
// endpoint emits one anyway. The execution-layer gate in the run engine
// stays the independent second door.
it("OpenAI compatible provider drops native tool calls when allowToolCalls is false", async () => {
  const provider = new OpenAiCompatibleProvider({
    id: "native-gated",
    kind: "openai-compatible",
    endpoint: "https://api.example.test/v1",
    fetchImpl: async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"Found "}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"messages.search","arguments":"{\\"query\\":\\"invoice\\"}"}}]}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      "data: [DONE]",
    ]),
  });

  const events = [];
  for await (const event of provider.streamChat({
    requestId: "123e4567-e89b-12d3-a456-426614174005",
    providerId: "native-gated",
    model: "test-model",
    messages: [{ role: "user", content: "Find an invoice" }],
    tools: [],
    allowToolCalls: false,
    responseFormat: "text",
  })) events.push(event);

  assert.deepEqual(events.filter((event) => event.type === "tool_call"), []);
  assert.deepEqual(events.filter((event) => event.type === "text_delta").map((event) => event.type === "text_delta" ? event.delta : ""), ["Found "]);
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "stop" });
});

it("OpenAI compatible provider drops inline tool calls when allowToolCalls is false", async () => {
  const provider = new OpenAiCompatibleProvider({
    id: "inline-gated",
    kind: "openai-compatible",
    endpoint: "https://api.example.test/v1",
    fetchImpl: async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"Looking for it. <tool_call><function=messages.search><parameter={\\"query\\":\\"invoice\\"}</parameter></function></tool_call>"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]",
    ]),
  });

  const events = [];
  for await (const event of provider.streamChat({
    requestId: "123e4567-e89b-12d3-a456-426614174006",
    providerId: "inline-gated",
    model: "test-model",
    messages: [{ role: "user", content: "Find an invoice" }],
    tools: [],
    allowToolCalls: false,
    responseFormat: "text",
  })) events.push(event);

  assert.deepEqual(events.filter((event) => event.type === "tool_call"), []);
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "stop" });
});

it("OpenAI compatible provider embeds inputs through the /embeddings endpoint", async () => {
  const requests: Array<{ url: string; body: string }> = [];
  const provider = new OpenAiCompatibleProvider({
    id: "embedding-provider",
    kind: "openai-compatible",
    endpoint: "https://api.example.test/v1",
    fetchImpl: async (input, init) => {
      requests.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({
        data: [
          { embedding: [0.1, 0.2, 0.3] },
          { embedding: [0.4, -0.5, 0.6] },
        ],
        usage: { prompt_tokens: 7, total_tokens: 7 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  const response = await provider.embed({
    requestId: "123e4567-e89b-12d3-a456-426614174010",
    providerId: "embedding-provider",
    model: "text-embedding-3-small",
    inputs: ["Quarterly report is ready", "Schedule the review"],
  });

  assert.equal(requests.length, 1);
  assert.match(requests[0]!.url, /api\.example\.test\/v1\/embeddings$/);
  assert.deepEqual(JSON.parse(requests[0]!.body) as { model: string; input: string[] }, {
    model: "text-embedding-3-small",
    input: ["Quarterly report is ready", "Schedule the review"],
  });
  assert.deepEqual(response, {
    vectors: [
      [0.1, 0.2, 0.3],
      [0.4, -0.5, 0.6],
    ],
    usage: { inputTokens: 7, totalTokens: 7 },
  });
});

it("OpenAI compatible provider advertises embeddings capability for every served kind", async () => {
  for (const kind of ["openai-compatible", "ollama"] as const) {
    const provider = new OpenAiCompatibleProvider({
      id: `cap-${kind}`,
      kind,
      endpoint: "http://127.0.0.1:11434/v1",
    });
    const capabilities = await provider.getCapabilities();
    assert.equal(capabilities.embeddings, true);
  }
});

it("OpenAI compatible provider maps embedding errors to stable agent errors", async () => {
  const provider = new OpenAiCompatibleProvider({
    id: "embedding-error",
    kind: "openai-compatible",
    endpoint: "https://api.example.test/v1",
    fetchImpl: async () => new Response(JSON.stringify({ error: "model not found" }), { status: 404 }),
  });
  await assert.rejects(provider.embed({
    requestId: "123e4567-e89b-12d3-a456-426614174011",
    providerId: "embedding-error",
    model: "missing-embedder",
    inputs: ["text"],
  }), (error: { code?: string; retryable?: boolean }) => error.code === "PROVIDER_ERROR" && error.retryable === false);
});

it("OpenAI compatible provider rejects an embedding response that is misaligned or non-finite", async () => {
  // Malformed embedding payloads are mapped to a stable provider error.
  const providerError = (error: { code?: string; retryable?: boolean }) =>
    error.code === "PROVIDER_ERROR" && error.retryable === true;

  const misaligned = new OpenAiCompatibleProvider({
    id: "embedding-invalid",
    kind: "openai-compatible",
    endpoint: "https://api.example.test/v1",
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ embedding: [0.1] }] }), { status: 200 }),
  });
  await assert.rejects(misaligned.embed({
    requestId: "123e4567-e89b-12d3-a456-426614174012",
    providerId: "embedding-invalid",
    model: "text-embedding-3-small",
    inputs: ["one", "two"],
  }), providerError);

  const nonFinite = new OpenAiCompatibleProvider({
    id: "embedding-nonfinite",
    kind: "openai-compatible",
    endpoint: "https://api.example.test/v1",
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ embedding: [Number.NaN] }] }), { status: 200 }),
  });
  await assert.rejects(nonFinite.embed({
    requestId: "123e4567-e89b-12d3-a456-426614174013",
    providerId: "embedding-nonfinite",
    model: "text-embedding-3-small",
    inputs: ["text"],
  }), providerError);
});

it("OpenAI compatible provider completes at [DONE] without waiting for the connection to close", async () => {
  const provider = new OpenAiCompatibleProvider({
    id: "done-hold-open",
    kind: "openai-compatible",
    endpoint: "https://api.example.test/v1",
    timeoutMs: 1_000,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Done."}}]}\n\n'));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        // Deliberately never close: some deployments keep the connection open
        // after [DONE], so EOF must not be required to complete the stream.
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const events = [];
  for await (const event of provider.streamChat({
    requestId: "123e4567-e89b-12d3-a456-426614174030",
    providerId: "done-hold-open",
    model: "gpt-test",
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
    allowToolCalls: false,
    responseFormat: "text",
  })) events.push(event);
  assert.deepEqual(events.map((event) => event.type), ["response_started", "text_delta", "completed"]);
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "stop" });
});

// The tool_calls an assistant turn contributes are re-serialized into the next
// chat-completions body, so a model-controlled payload arrives here with no
// depth bound of its own.
// Built by string repetition, never by JSON.stringify of a deep object: the
// engine's serializer is the recursive walk being guarded.
function deepJson(levels: number): unknown {
  return JSON.parse(`${'{"nested":'.repeat(levels)}"leaf"${"}".repeat(levels)}`);
}

function historyWithToolInput(input: unknown): ProviderChatRequest {
  return {
    requestId: "123e4567-e89b-12d3-a456-426614174040",
    providerId: "local-ollama",
    model: "gpt-test",
    messages: [
      { role: "user", content: "Find invoices" },
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", toolName: "messages.search", input, requestedAt: "2026-01-01T00:00:00.000Z" }] },
    ],
    tools: [],
    allowToolCalls: true,
    responseFormat: "text",
  };
}

it("OpenAI compatible provider refuses to resend a history carrying an inadmissible tool input", async () => {
  const requests: Request[] = [];
  const provider = new OpenAiCompatibleProvider({
    id: "local-ollama",
    kind: "ollama",
    endpoint: "http://127.0.0.1:11434/v1",
    fetchImpl: async (input) => {
      requests.push(new Request(input));
      return sseResponse(["data: [DONE]"]);
    },
  });

  const events = [];
  // A guard that raised instead of yielding would reject here.
  for await (const event of provider.streamChat(historyWithToolInput(deepJson(5_000)) as never)) events.push(event);

  // The guard fires before the request body is serialized, so no call is made.
  assert.deepEqual(requests.length, 0);
  assert.deepEqual(events, [
    { type: "error", error: { code: "TOOL_INPUT_INVALID", message: "The provider returned tool call arguments that are not usable JSON input.", retryable: false } },
    { type: "completed", finishReason: "content-filter" },
  ]);
});

it("OpenAI compatible provider still replays a tool input nested exactly at the budget", async () => {
  const requests: Request[] = [];
  const provider = new OpenAiCompatibleProvider({
    id: "local-ollama",
    kind: "ollama",
    endpoint: "http://127.0.0.1:11434/v1",
    fetchImpl: async (input) => {
      requests.push(new Request(input));
      return sseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}', "data: [DONE]"]);
    },
  });

  const events = [];
  for await (const event of provider.streamChat(historyWithToolInput(deepJson(maxJsonDepth)) as never)) events.push(event);

  assert.deepEqual(requests.length, 1);
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "stop" });
  assert.equal(events.some((event) => event.type === "error"), false);
});

// Self-heal contract shared with anthropic/openai-responses providers: malformed
// model JSON degrades to an empty tool input so the tool's input validation
// rejects it and the engine feeds the error back to the model, instead of the
// provider terminating the turn with a non-retryable error.
it("OpenAI compatible provider degrades malformed tool JSON to an empty input instead of failing the turn", async () => {
  const provider = new OpenAiCompatibleProvider({
    id: "local-ollama",
    kind: "ollama",
    endpoint: "http://127.0.0.1:11434/v1",
    fetchImpl: async () => sseResponse([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"messages.search","arguments":"{\\"query\\":inv"}}]}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      "data: [DONE]",
    ]),
  });

  const events = [];
  for await (const event of provider.streamChat(bareToolStreamRequest())) events.push(event);

  const toolCall = events.find((event) => event.type === "tool_call")?.call;
  assert.deepEqual(toolCall, { id: "call-1", toolName: "messages.search", input: {}, requestedAt: toolCall?.requestedAt });
  assert.equal(events.some((event) => event.type === "error"), false);
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "tool-calls" });
});

it("OpenAI compatible provider treats a no-argument tool call as an empty input", async () => {
  const provider = new OpenAiCompatibleProvider({
    id: "local-ollama",
    kind: "ollama",
    endpoint: "http://127.0.0.1:11434/v1",
    fetchImpl: async () => sseResponse([
      // Several compatible services omit the arguments member entirely for
      // no-arg tools; this must not fail the turn.
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-2","function":{"name":"folders.list"}}]}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      "data: [DONE]",
    ]),
  });

  const events = [];
  for await (const event of provider.streamChat(bareToolStreamRequest())) events.push(event);

  const toolCall = events.find((event) => event.type === "tool_call")?.call;
  assert.deepEqual(toolCall, { id: "call-2", toolName: "folders.list", input: {}, requestedAt: toolCall?.requestedAt });
  assert.equal(events.some((event) => event.type === "error"), false);
});

it("OpenAI compatible provider skips tool calls without an id instead of failing the turn", async () => {
  const provider = new OpenAiCompatibleProvider({
    id: "local-ollama",
    kind: "ollama",
    endpoint: "http://127.0.0.1:11434/v1",
    fetchImpl: async () => sseResponse([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"folders.list","arguments":"{}"}}]}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      "data: [DONE]",
    ]),
  });

  const events = [];
  for await (const event of provider.streamChat(bareToolStreamRequest())) events.push(event);

  assert.equal(events.some((event) => event.type === "tool_call"), false);
  assert.equal(events.some((event) => event.type === "error"), false);
  // The stream's finish_reason still says tool_calls; the runtime maps that
  // provider-lexical reason onto the UI enum before it reaches the client.
  assert.deepEqual(events.at(-1), { type: "completed", finishReason: "tool-calls" });
});

function bareToolStreamRequest(): ProviderChatRequest {
  return {
    requestId: "123e4567-e89b-12d3-a456-426614174050",
    providerId: "local-ollama",
    model: "gpt-test",
    messages: [{ role: "user", content: "List folders" }],
    tools: [{
      name: "folders.list",
      title: "List folders",
      description: "List mail folders.",
      category: "folders",
      executionMode: "read",
      requiredScopes: ["read:messages"],
      accountAccess: "required",
      confirmationPolicy: "never",
      availableToExternal: true,
    }],
    allowToolCalls: true,
    responseFormat: "text",
  };
}

it("OpenAI compatible provider captures and replays Google thought_signature via extra_content", async () => {
  const requests: { body: string }[] = [];
  let turn = 0;
  const provider = new OpenAiCompatibleProvider({
    id: "gemini-openai",
    kind: "openai-compatible",
    endpoint: "https://generativelanguage.googleapis.com/v1beta/openai",
    fetchImpl: async (_input, init) => {
      requests.push({ body: String(init?.body ?? "") });
      turn += 1;
      if (turn === 1) {
        return sseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"time.now","arguments":"{}"},"extra_content":{"google":{"thought_signature":"sig-oai-1"}}},{"index":1,"id":"call-2","function":{"name":"folders.list","arguments":"{}"}}]}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
          "data: [DONE]",
        ]);
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}',
        "data: [DONE]",
      ]);
    },
  });

  const toolCalls = [];
  for await (const event of provider.streamChat(bareToolStreamRequest())) {
    if (event.type === "tool_call") toolCalls.push(event.call);
  }
  assert.equal(toolCalls.length, 2);
  assert.equal(toolCalls[0]!.thoughtSignature, "sig-oai-1");
  assert.equal(toolCalls[1]!.thoughtSignature, undefined);

  for await (const _event of provider.streamChat({
    ...bareToolStreamRequest(),
    messages: [
      { role: "user", content: "List folders" },
      { role: "assistant", content: "", toolCalls },
      { role: "tool", toolCallId: "call-1", content: '{"now":"2026-12-28T14:46:00Z"}' },
      { role: "tool", toolCallId: "call-2", content: '{"folders":[]}' },
    ],
  })) {
    // drain
  }

  const replayBody = JSON.parse(requests[1]!.body) as { messages: { role: string; tool_calls?: Record<string, unknown>[] }[] };
  const assistantTools = replayBody.messages[1]!.tool_calls!;
  assert.deepEqual(assistantTools[0]!.extra_content, { google: { thought_signature: "sig-oai-1" } });
  assert.equal("extra_content" in assistantTools[1]!, false);
});

it("OpenAI compatible provider maps reasoningEffort to reasoning_effort and omits auto", async () => {
  const requests: { body: string }[] = [];
  const provider = new OpenAiCompatibleProvider({
    id: "compat-test",
    kind: "openai-compatible",
    endpoint: "https://api.example.com/v1",
    fetchImpl: async (_input, init) => {
      requests.push({ body: String(init?.body ?? "") });
      return sseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}', "data: [DONE]"]);
    },
  });
  for await (const _e of provider.streamChat({ ...bareToolStreamRequest(), reasoningEffort: "auto" })) { /* drain */ }
  for await (const _e of provider.streamChat({ ...bareToolStreamRequest(), reasoningEffort: "high" })) { /* drain */ }
  const b0 = JSON.parse(requests[0]!.body) as { reasoning_effort?: unknown };
  const b1 = JSON.parse(requests[1]!.body) as { reasoning_effort?: unknown };
  assert.equal(b0.reasoning_effort, undefined);
  assert.equal(b1.reasoning_effort, "high");
});
