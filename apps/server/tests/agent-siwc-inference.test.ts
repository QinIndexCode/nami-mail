import { expect, it, vi } from "vitest";
import type { ProviderChatRequest, ProviderStreamEvent } from "@nami/agent-contracts";
import { SiwcInferenceError, SiwcInferenceProvider } from "../src/agent/siwc/inference.js";

const syntheticToken = "synthetic-siwc-access-token";
const userRequest: ProviderChatRequest = {
  requestId: "request-1",
  providerId: "preview",
  model: "signed-in-model",
  messages: [{ role: "user", content: "Hello" }],
  tools: [],
  allowToolCalls: false,
  responseFormat: "text",
};

function makeProvider(fetchImpl: typeof fetch) {
  return new SiwcInferenceProvider({ id: "preview", getAccessToken: async () => syntheticToken, fetchImpl });
}

async function collect(source: AsyncIterable<ProviderStreamEvent>): Promise<ProviderStreamEvent[]> {
  const events: ProviderStreamEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

function sse(...events: Array<Record<string, unknown> | "[DONE]">): Response {
  return new Response(events.map((event) => `data: ${event === "[DONE]" ? event : JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream", "x-request-id": "request-upstream" },
  });
}

it("reads the signed-in model catalog's visible entries in API order", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
    models: [
      { slug: "second-alphabetically", display_name: "Model Two", visibility: "list", extra: true },
      { slug: "internal-model", display_name: "Internal model", visibility: "hidden" },
      { slug: "first-alphabetically", display_name: "Model One", visibility: "list" },
    ],
  }));
  const getAccessToken = vi.fn(async () => syntheticToken);
  const provider = new SiwcInferenceProvider({ id: "preview", getAccessToken, fetchImpl });

  await expect(provider.listModels({ mode: "interactive" })).resolves.toEqual([
    { slug: "second-alphabetically", displayName: "Model Two" },
    { slug: "first-alphabetically", displayName: "Model One" },
  ]);
  const [url, init] = fetchImpl.mock.calls[0]!;
  expect(String(url)).toBe("https://api.openai.com/v1/models");
  expect(init).toMatchObject({ method: "GET", redirect: "error" });
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${syntheticToken}`);
  expect(getAccessToken).toHaveBeenCalledWith(init?.signal, "interactive");
});

it("rejects a model catalog with the ordinary API key data array instead of the ChatGPT models array", async () => {
  const provider = makeProvider(async () => Response.json({ data: [{ id: "ordinary-api-model" }] }));
  await expect(provider.listModels()).rejects.toBeInstanceOf(SiwcInferenceError);
  await expect(provider.healthCheck()).resolves.toMatchObject({ state: "unavailable" });
});

it("sends replayed text history and instructions via stateless Responses streaming", async () => {
  const bytes = new TextEncoder().encode([
    ": a heartbeat\r\n\r\n",
    'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta",\r\ndata: "delta":"你好"}\r\n\r\n',
    'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":2,"input_tokens_details":{"cached_tokens":3}}}}\r\n\r\n',
  ].join(""));
  const utf8Boundary = bytes.indexOf(0xe4) + 1;
  const cancel = vi.fn();
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, utf8Boundary));
      controller.enqueue(bytes.slice(utf8Boundary));
    },
    cancel,
  }), { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
  const getAccessToken = vi.fn(async () => syntheticToken);
  const provider = new SiwcInferenceProvider({ id: "preview", getAccessToken, fetchImpl });

  const events = await collect(provider.streamChat({
    ...userRequest,
    messages: [
      { role: "system", content: "System rules" },
      { role: "system", content: "Labelled context" },
      { role: "user", content: "Previous question" },
      { role: "assistant", content: "Previous answer" },
      { role: "user", content: [{ type: "text", text: "Follow-up" }] },
    ],
    maxOutputTokens: 1800,
    temperature: 0.2,
  }));

  const [url, init] = fetchImpl.mock.calls[0]!;
  expect(String(url)).toBe("https://api.openai.com/v1/responses");
  expect(init).toMatchObject({ method: "POST", redirect: "error" });
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${syntheticToken}`);
  expect(getAccessToken).toHaveBeenCalledWith(init?.signal, "background");
  expect(JSON.parse(String(init?.body))).toEqual({
    model: userRequest.model,
    input: [
      { role: "user", content: "Previous question" },
      { role: "assistant", content: "Previous answer" },
      { role: "user", content: "Follow-up" },
    ],
    instructions: "System rules\nLabelled context",
    store: false,
    stream: true,
  });
  expect(events).toEqual([
    { type: "response_started", responseId: userRequest.requestId },
    { type: "text_delta", delta: "你好" },
    { type: "usage", usage: { inputTokens: 12, outputTokens: 2, cachedInputTokens: 3 } },
    { type: "completed", finishReason: "stop" },
  ]);
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([
  { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: syntheticToken } } },
  { type: "error", code: "subscription_sharing_unsupported_capability", param: "input[0].content", message: syntheticToken },
  { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } },
  "[DONE]",
  undefined,
] as const)("fails when a stream has no successful completion: %j", async (terminal) => {
  const provider = makeProvider(async () => sse(
    { type: "response.output_text.delta", delta: "Partial" }, ...(terminal ? [terminal] : []),
  ));
  const events = await collect(provider.streamChat(userRequest));

  expect(events).toContainEqual({ type: "text_delta", delta: "Partial" });
  expect(events.at(-2)).toMatchObject({ type: "error" });
  expect(events.at(-1)).toEqual({ type: "completed", finishReason: "content-filter" });
  expect(JSON.stringify(events)).not.toContain(syntheticToken);
  if (terminal && terminal !== "[DONE]" && terminal.type === "response.failed") {
    expect(events.at(-2)).toMatchObject({ type: "error", error: {
      code: "PROVIDER_RATE_LIMITED", retryable: false,
      details: { upstreamCode: "subscription_sharing_usage_limit_exceeded", requestId: "request-upstream" },
    } });
  }
  if (terminal && terminal !== "[DONE]" && terminal.type === "error") {
    expect(events.at(-2)).toMatchObject({ type: "error", error: {
      code: "NOT_SUPPORTED", retryable: false,
      details: { upstreamCode: "subscription_sharing_unsupported_capability", param: "input[0].content" },
    } });
  }
});

it("keeps the structured HTTP authorization code without including provider text", async () => {
  const provider = makeProvider(async () => Response.json({ error: {
    code: "chatpass_v2_scope_not_authorized", param: "model", message: syntheticToken,
  } }, { status: 403, headers: { "x-request-id": "request-upstream" } }));
  await expect(provider.listModels()).rejects.toMatchObject({ statusCode: 403, agentError: {
    code: "SCOPE_DENIED", retryable: false,
    details: { upstreamCode: "chatpass_v2_scope_not_authorized", param: "model", requestId: "request-upstream" },
  } });
  const events = await collect(provider.streamChat(userRequest));
  expect(JSON.stringify(events)).not.toContain(syntheticToken);
  expect(events[0]).toMatchObject({ type: "error", error: { code: "SCOPE_DENIED" } });
});

it.each<Partial<ProviderChatRequest>>([
  { responseFormat: "json" },
  { allowToolCalls: true, tools: [{
    name: "messages.search", title: "Find messages", description: "Find messages by query.", category: "messages",
    executionMode: "read", requiredScopes: ["read:messages"], accountAccess: "required",
    confirmationPolicy: "never", availableToExternal: true,
  }] },
  { messages: [{ role: "tool", content: "Previous tool output", toolCallId: "prior-call" }] },
  { messages: [{ role: "user", content: [{ type: "image_url", imageUrl: { url: "https://example.test/image.png" } }] }] },
  { messages: [{ role: "user", content: [{ type: "document", document: { url: "data:application/pdf,synthetic", mimeType: "application/pdf" } }] }] },
])("rejects unsupported requests before getting credentials: %j", async (overrides) => {
  const fetchImpl = vi.fn<typeof fetch>();
  const getAccessToken = vi.fn(async () => syntheticToken);
  const provider = new SiwcInferenceProvider({ id: "preview", getAccessToken, fetchImpl });
  const events = await collect(provider.streamChat({ ...userRequest, ...overrides }));
  expect(events[0]).toMatchObject({ type: "error", error: { code: "NOT_SUPPORTED", retryable: false } });
  expect(getAccessToken).not.toHaveBeenCalled();
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("cancels a pending token acquisition without issuing an HTTP request", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const caller = new AbortController();
  let supplyToken!: (token: string) => void;
  const token = new Promise<string>((resolve) => { supplyToken = resolve; });
  const getAccessToken = vi.fn(async () => token);
  const provider = new SiwcInferenceProvider({ id: "preview", getAccessToken, fetchImpl });
  const events = collect(provider.streamChat(userRequest, { signal: caller.signal, mode: "interactive" }));

  caller.abort();
  await expect(events).resolves.toMatchObject([
    { type: "error", error: { code: "CANCELLED" } },
    { type: "completed", finishReason: "cancelled" },
  ]);
  supplyToken(syntheticToken);
  await Promise.resolve();
  expect(getAccessToken).toHaveBeenCalledWith(expect.any(AbortSignal), "interactive");
  expect(fetchImpl).not.toHaveBeenCalled();
});
