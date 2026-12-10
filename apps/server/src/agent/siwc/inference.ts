import {
  createAgentError,
  type AgentError,
  type LlmProvider,
  type ProviderCallOptions,
  type ProviderCapabilities,
  type ProviderChatRequest,
  type ProviderHealth,
  type ProviderStreamEvent,
  type ProviderTokenUsage,
} from "@nami/agent-contracts";
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from "../context-budget.js";
import {
  asRecord,
  awaitAbortable,
  linesFrom,
  maximumSseLineBytes,
  providerRequest,
  safeMessage,
  statusError,
  type ProviderResponseLease,
} from "../provider-common.js";
import { SIWC_RESOURCE, SiwcOAuthError } from "./oauth.js";

export type SiwcModel = { slug: string; displayName: string };

export type SiwcInferenceOptions = {
  id: string;
  getAccessToken: (signal: AbortSignal, mode: "interactive" | "background") => Promise<string>;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
  contextWindow?: number;
};

export class SiwcInferenceError extends Error {
  constructor(readonly agentError: AgentError, readonly statusCode = 502) {
    super(agentError.message);
    this.name = "SiwcInferenceError";
  }
}

const resource = new URL(`${SIWC_RESOURCE}/`);

function upstreamIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.[\]-]{1,160}$/u.test(value) ? value : undefined;
}

function upstreamError(value: unknown, status?: number, requestId?: string): SiwcInferenceError {
  const upstream = asRecord(value);
  const upstreamCode = upstreamIdentifier(upstream?.code);
  const param = upstreamIdentifier(upstream?.param);
  const fallback = status === undefined
    ? createAgentError({ code: "PROVIDER_ERROR", message: "The ChatGPT response did not complete.", retryable: true })
    : statusError(status);
  const details = {
    ...(upstreamCode ? { upstreamCode } : {}),
    ...(param ? { param } : {}),
    ...(requestId ? { requestId } : {}),
  };
  const mapped = (() => {
    switch (upstreamCode) {
      case "subscription_sharing_user_not_eligible":
        return { code: "PERMISSION_DENIED", message: "This account or workspace is not eligible for ChatGPT plan usage.", retryable: false } as const;
      case "subscription_sharing_usage_limit_exceeded":
        return { code: "PROVIDER_RATE_LIMITED", message: "ChatGPT plan usage has reached a limit.", suggestion: "Check https://chatgpt.com/settings/usage before trying again.", retryable: false } as const;
      case "subscription_sharing_usage_unavailable":
      case "subscription_sharing_user_unavailable":
        return { code: "PROVIDER_UNAVAILABLE", message: "ChatGPT plan usage is temporarily unavailable.", retryable: true } as const;
      case "subscription_sharing_unsupported_capability":
      case "subscription_sharing_route_not_supported":
        return { code: "NOT_SUPPORTED", message: "ChatGPT plan usage does not support this request.", retryable: false } as const;
      case "subscription_sharing_invalid_user":
        return { code: "PROVIDER_AUTH_FAILED", message: "ChatGPT could not validate the signed-in account.", retryable: false } as const;
      case "chatpass_v2_scope_not_authorized":
      case "chatpass_v2_invalid_authorization_context":
        return { code: "SCOPE_DENIED", message: "The ChatGPT grant does not authorize this request.", retryable: false } as const;
      default:
        return fallback;
    }
  })();
  return new SiwcInferenceError({ ...mapped, ...(Object.keys(details).length ? { details } : {}) }, status);
}

function asInferenceError(error: unknown, options: ProviderCallOptions, lease?: ProviderResponseLease): SiwcInferenceError {
  if (error instanceof SiwcInferenceError) return error;
  if (error instanceof SiwcOAuthError) {
    return new SiwcInferenceError(createAgentError({
      code: error.retryable ? "PROVIDER_UNAVAILABLE" : "PROVIDER_AUTH_FAILED",
      message: error.retryable ? "The ChatGPT credential could not be renewed." : "The ChatGPT credential is unavailable.",
      retryable: error.retryable,
      details: { credentialCode: error.code },
    }), error.retryable ? 503 : 401);
  }
  const mapped = safeMessage(error, { signal: options.signal, timedOut: lease?.timedOut() });
  return new SiwcInferenceError(mapped, mapped.code === "PROVIDER_TIMEOUT" ? 504 : mapped.code === "CANCELLED" ? 499 : 502);
}

function textOnlyRequest(request: ProviderChatRequest) {
  const reject = (message: string) => new SiwcInferenceError(createAgentError({ code: "NOT_SUPPORTED", message }), 400);
  if (request.responseFormat !== "text") throw reject("The ChatGPT plan adapter currently supports text responses only.");
  if (request.allowToolCalls && request.tools.length) throw reject("The ChatGPT plan adapter currently supports chat without tools.");

  const system: string[] = [];
  const input: { role: "user" | "assistant"; content: string }[] = [];
  for (const message of request.messages) {
    if (message.role === "tool" || message.toolCallId || message.toolCalls?.length) {
      throw reject("The ChatGPT plan adapter cannot replay tool calls or results in chat history.");
    }
    let content = "";
    if (typeof message.content === "string") content = message.content;
    else for (const part of message.content) {
      if (part.type !== "text") throw reject("The ChatGPT plan adapter currently supports text input only.");
      content += part.text;
    }

    if (message.role === "system") {
      if (content.trim()) system.push(content);
    } else input.push({ role: message.role, content: content || " " });
  }
  if (!input.length) throw new SiwcInferenceError(createAgentError({ code: "INVALID_ARGUMENT", message: "ChatGPT chat needs an input message." }), 400);

  const instructions = system.join("\n");
  // Whitelist the preview's fields. It does not accept the shared contract's
  // maxOutputTokens or temperature settings on the wire.
  return { model: request.model, input, store: false, stream: true, ...(instructions ? { instructions } : {}) };
}

function usageFrom(value: unknown): ProviderTokenUsage {
  const usage = asRecord(value);
  const result: ProviderTokenUsage = {};
  const entries = [
    ["inputTokens", usage?.input_tokens],
    ["outputTokens", usage?.output_tokens],
    ["totalTokens", usage?.total_tokens],
    ["cachedInputTokens", asRecord(usage?.input_tokens_details)?.cached_tokens],
  ] as const;
  for (const [field, count] of entries) {
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) result[field] = count;
  }
  return result;
}

async function* responseEvents(body: NonNullable<Response["body"]>, signal: AbortSignal): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let payload = "";
  try {
    while (true) {
      const chunk = await awaitAbortable(reader.read(), signal);
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      const decoded = linesFrom(buffer, chunk.done);
      buffer = decoded.remaining;
      if (buffer.length > maximumSseLineBytes) throw new Error("The ChatGPT stream frame was too large.");
      for (const line of decoded.lines) {
        if (line.startsWith("data:")) {
          const value = line.slice(5).replace(/^ /u, "");
          payload = payload ? `${payload}\n${value}` : value;
          if (payload.length > maximumSseLineBytes) throw new Error("The ChatGPT stream frame was too large.");
        } else if (!line && payload) {
          if (payload === "[DONE]") return;
          const parsed = asRecord(JSON.parse(payload));
          if (!parsed) throw new Error("ChatGPT returned an invalid stream event.");
          payload = "";
          yield parsed;
        }
      }
      if (chunk.done) return;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class SiwcInferenceProvider implements LlmProvider {
  readonly kind = "chatgpt-plan" as const;
  readonly id: string;

  constructor(private readonly config: SiwcInferenceOptions) {
    this.id = config.id;
  }

  async getCapabilities(): Promise<ProviderCapabilities> {
    return {
      chatCompletion: false,
      responses: true,
      streaming: true,
      toolCalling: false,
      structuredOutput: false,
      embeddings: false,
      vision: false,
      contextWindow: this.config.contextWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
    };
  }

  async listModels(options: ProviderCallOptions = {}): Promise<SiwcModel[]> {
    let lease: ProviderResponseLease | undefined;
    try {
      lease = await this.request("models", { method: "GET", headers: { accept: "application/json" } }, options);
      const body = asRecord(await awaitAbortable(lease.response.json(), lease.signal));
      if (!Array.isArray(body?.models)) throw new Error("ChatGPT returned an invalid model catalog.");
      return body.models.flatMap((value): SiwcModel[] => {
        const model = asRecord(value);
        if (model?.visibility !== "list") return [];
        if (typeof model.slug !== "string" || !model.slug.trim() || typeof model.display_name !== "string" || !model.display_name.trim()) {
          throw new Error("ChatGPT returned an invalid visible model.");
        }
        return [{ slug: model.slug, displayName: model.display_name }];
      });
    } catch (error) {
      throw asInferenceError(error, options, lease);
    } finally {
      lease?.release();
    }
  }

  async healthCheck(options: ProviderCallOptions = {}): Promise<ProviderHealth> {
    try {
      await this.listModels(options);
      return { state: "ready", checkedAt: new Date().toISOString() };
    } catch (error) {
      return { state: "unavailable", checkedAt: new Date().toISOString(), error: asInferenceError(error, options).agentError };
    }
  }

  async *streamChat(request: ProviderChatRequest, options: ProviderCallOptions = {}): AsyncGenerator<ProviderStreamEvent> {
    let lease: ProviderResponseLease | undefined;
    try {
      const body = textOnlyRequest(request);
      lease = await this.request("responses", {
        method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify(body),
      }, options);
      const response = lease.response;
      if (!response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
        throw new Error("ChatGPT returned no response stream.");
      }

      const requestId = upstreamIdentifier(response.headers.get("x-request-id"));
      yield { type: "response_started", responseId: request.requestId };
      for await (const event of responseEvents(response.body, lease.signal)) {
        if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
          if (typeof event.delta === "string" && event.delta) yield { type: "text_delta", delta: event.delta };
        } else if (event.type === "response.reasoning_summary_text.delta") {
          if (typeof event.delta === "string" && event.delta) yield { type: "reasoning_delta", delta: event.delta };
        } else if (event.type === "response.completed") {
          const terminal = asRecord(event.response);
          if (!terminal || (terminal.status !== undefined && terminal.status !== "completed")) throw new Error("ChatGPT returned an invalid completion event.");
          const usage = usageFrom(terminal.usage);
          if (Object.keys(usage).length) yield { type: "usage", usage };
          yield { type: "completed", finishReason: "stop" };
          return;
        } else if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "error") {
          throw upstreamError(asRecord(event.response)?.error ?? event.error ?? event, undefined, requestId);
        }
      }
      throw new SiwcInferenceError(createAgentError({ code: "PROVIDER_ERROR", message: "The ChatGPT stream ended before completion.", retryable: true }));
    } catch (error) {
      const mapped = asInferenceError(error, options, lease).agentError;
      yield { type: "error", error: mapped };
      yield { type: "completed", finishReason: mapped.code === "CANCELLED" ? "cancelled" : "content-filter" };
    } finally {
      lease?.release();
    }
  }

  private async request(path: "models" | "responses", init: RequestInit, options: ProviderCallOptions): Promise<ProviderResponseLease> {
    const fetchImpl = this.config.fetchImpl ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    // The shared request lease covers renewal, fetch, and body consumption.
    // Passing its signal through also keeps a cancelled call from sending after
    // an asynchronous token getter eventually returns.
    const lease = await providerRequest(resource, path, { ...init, ...(timeoutMs === undefined ? {} : { timeoutMs }) }, options.signal,
      async (url, request) => {
        const signal = request!.signal!;
        signal.throwIfAborted();
        const token = await this.config.getAccessToken(signal, options.mode ?? "background");
        signal.throwIfAborted();
        if (!token) throw new SiwcInferenceError(createAgentError({ code: "PROVIDER_AUTH_FAILED", message: "The ChatGPT access token is unavailable." }), 401);
        const headers = new Headers(request?.headers);
        headers.set("authorization", `Bearer ${token}`);
        return fetchImpl(url, { ...request, headers });
      });
    if (lease.response.ok) return lease;

    try {
      const value = await awaitAbortable(lease.response.json(), lease.signal).catch(() => undefined);
      if (lease.signal.aborted) throw asInferenceError(lease.signal.reason, options, lease);
      throw upstreamError(asRecord(value)?.error, lease.response.status, upstreamIdentifier(lease.response.headers.get("x-request-id")));
    } finally {
      lease.release();
    }
  }
}
