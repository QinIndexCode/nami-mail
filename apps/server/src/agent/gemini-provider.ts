import {
  awaitAbortable,
  boundedThoughtSignature,
  createProviderToolNames,
  endpointUrl,
  geminiThinkingConfig,
  hasUnsafeToolArguments,
  linesFrom,
  maximumSseLineBytes,
  maximumToolArgumentsBytes,
  providerErrorFromResponse,
  providerRequest,
  safeMessage,
  statusError,
  streamCompletionEvents,
  streamFailureEvents,
  unsafeToolArgumentsError,
  asRecord,
  type ProviderResponseLease,
  type ProviderToolNames,
} from "./provider-common.js";
import {
  createAgentError,
  safeStringifyJson,
  type AgentToolDescriptor,
  type LlmProvider,
  type ProviderCapabilities,
  type ProviderChatMessage,
  type ProviderChatRequest,
  type ProviderHealth,
  type ProviderStreamEvent,
  type ProviderTokenUsage,
  type ToolCall,
} from "@nami/agent-contracts";

export type GeminiProviderOptions = {
  id: string;
  endpoint: string;
  apiKey?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
};

type ProviderFinishReason = "stop" | "length" | "tool-calls" | "content-filter" | "cancelled";

type PendingFunctionCall = {
  name: string;
  args: string;
  thoughtSignature?: string;
};

/**
 * Converts the unified chat history into the Gemini GenerateContent format:
 * system prompts go to the top-level `systemInstruction`, tool results become
 * `functionResponse` parts inside user turns, and assistant tool calls become
 * `functionCall` parts inside model turns. Adjacent same-role turns are merged
 * because the Gemini API requires strictly alternating user/model roles.
 */
export function geminiContents(request: ProviderChatRequest, names: ProviderToolNames): { system?: string; contents: unknown[] } {
  const systemParts: string[] = [];
  const rest: ProviderChatMessage[] = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      const text = typeof message.content === "string" ? message.content : "";
      if (text.trim()) systemParts.push(text);
    } else {
      rest.push(message);
    }
  }

  // Gemini has no function-call ids; a functionResponse must reference the
  // function by name. Recover the name from the assistant call that produced
  // this turn's tool result.
  const toolNameById = new Map<string, string>();
  for (const message of rest) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) toolNameById.set(call.id, names.toWire(call.toolName));
    }
  }

  const converted: unknown[] = [];
  for (const message of rest) {
    if ((message.role === "user" || message.role === "tool") && message.toolCallId) {
      const name = toolNameById.get(message.toolCallId) ?? message.toolCallId;
      const rawText = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
      converted.push({
        role: "user",
        parts: [{ functionResponse: { name, response: toolOutput(rawText) } }],
      });
    } else if (message.role === "assistant") {
      const parts: unknown[] = [];
      if (message.content) {
        const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
        parts.push({ text });
      }
      for (const call of message.toolCalls ?? []) {
        const thoughtSignature = boundedThoughtSignature(call.thoughtSignature);
        parts.push({
          functionCall: { name: names.toWire(call.toolName), args: call.input },
          ...(thoughtSignature ? { thoughtSignature } : {}),
        });
      }
      if (!parts.length) parts.push({ text: " " });
      converted.push({ role: "model", parts });
    } else {
      const parts: unknown[] = [];
      if (typeof message.content === "string") {
        parts.push({ text: message.content || " " });
      } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === "text") {
            parts.push({ text: part.text });
          } else if (part.type === "image_url") {
            const match = part.imageUrl.url.match(/^data:([^;]+);base64,(.+)$/);
            if (match && match[1] && match[2]) {
              const mimeType = match[1].startsWith("image/") ? match[1] : "image/jpeg";
              parts.push({
                inlineData: {
                  mimeType,
                  data: match[2],
                },
              });
            }
          } else if (part.type === "document") {
            const match = part.document.url.match(/^data:([^;]+);base64,(.+)$/);
            if (match && match[1] && match[2]) {
              parts.push({
                inlineData: {
                  mimeType: part.document.mimeType || match[1],
                  data: match[2],
                },
              });
            }
          }
        }
      }
      if (!parts.length) parts.push({ text: " " });
      converted.push({ role: "user", parts });
    }
  }

  const contents: { role: string; parts: unknown[] }[] = [];
  for (const entry of converted) {
    const message = entry as { role: string; parts: unknown[] };
    const previous = contents.at(-1);
    if (previous && previous.role === message.role) {
      previous.parts.push(...message.parts);
    } else {
      contents.push({ role: message.role, parts: [...message.parts] });
    }
  }
  return {
    ...(systemParts.length ? { system: systemParts.join("\n") } : {}),
    contents,
  };
}

/** Gemin expects function response payloads to be JSON values, not strings. */
function toolOutput(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return { value: content };
  }
}

function geminiTools(tools: readonly AgentToolDescriptor[], names: ProviderToolNames): unknown[] {
  return tools.map((tool) => ({
    functionDeclarations: [
      {
        name: names.toWire(tool.name),
        description: tool.description,
        // `parameters` only accepts Gemini's Schema proto subset, which has no
        // `$schema` or `additionalProperties`; the registry fills every schema
        // with `z.toJSONSchema`, which emits both. `parametersJsonSchema`
        // accepts the standard JSON Schema document instead.
        ...(tool.parametersSchema
          ? { parametersJsonSchema: tool.parametersSchema }
          : { parameters: { type: "object" } }),
      },
    ],
  }));
}

function usageFrom(value: unknown): ProviderTokenUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const usage = value as Record<string, unknown>;
  const asCount = (entry: unknown): number | undefined =>
    typeof entry === "number" && Number.isInteger(entry) && entry >= 0 ? entry : undefined;
  const inputTokens = asCount(usage.promptTokenCount);
  const outputTokens = asCount(usage.candidatesTokenCount);
  const totalTokens = asCount(usage.totalTokenCount);
  const cachedTokens = asCount(usage.cachedContentTokenCount);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedInputTokens: cachedTokens } : {}),
  };
}

export class GeminiProvider implements LlmProvider {
  readonly id: string;
  readonly kind = "gemini" as const;
  private readonly endpoint: URL;
  private readonly apiKey: string | undefined;
  private readonly contextWindow: number;
  private readonly maxOutputTokens: number | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: GeminiProviderOptions) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(options.id)) throw new Error("The provider id is invalid.");
    this.id = options.id;
    this.endpoint = endpointUrl(options.endpoint);
    this.apiKey = options.apiKey?.trim() || undefined;
    this.contextWindow = options.contextWindow ?? 1_000_000;
    this.maxOutputTokens = options.maxOutputTokens;
    this.timeoutMs = Math.min(120_000, Math.max(1_000, options.timeoutMs ?? 45_000));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async getCapabilities(): Promise<ProviderCapabilities> {
    return {
      chatCompletion: true,
      responses: false,
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      embeddings: false,
      vision: true,
      contextWindow: this.contextWindow,
      ...(this.maxOutputTokens ? { maxOutputTokens: this.maxOutputTokens } : {}),
    };
  }

  async healthCheck(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ProviderHealth> {
    let lease: ProviderResponseLease | undefined;
    try {
      lease = await providerRequest(
        this.endpoint,
        "models?pageSize=1",
        { method: "GET", headers: this.authHeaders(), timeoutMs: options.timeoutMs ?? this.timeoutMs },
        options.signal,
        this.fetchImpl,
      );
      const response = lease.response;
      if (!response.ok) return { state: "unavailable", checkedAt: new Date().toISOString(), error: statusError(response.status) };
      void response.body?.cancel().catch(() => undefined);
      return { state: "ready", checkedAt: new Date().toISOString() };
    } catch (error) {
      return { state: "unavailable", checkedAt: new Date().toISOString(), error: safeMessage(error, { signal: options.signal }) };
    } finally {
      lease?.release();
    }
  }

  async *streamChat(request: ProviderChatRequest, options: { signal?: AbortSignal; timeoutMs?: number } = {}): AsyncIterable<ProviderStreamEvent> {
    if (hasUnsafeToolArguments(request.messages)) {
      yield { type: "error", error: unsafeToolArgumentsError() };
      yield { type: "completed", finishReason: "content-filter" };
      return;
    }
    const functionCalls = new Map<number, PendingFunctionCall>();
    // Wire names are remapped per request: providers reject the canonical
    // dotted ids, and the mapping also has to cover replayed tool calls.
    const names = createProviderToolNames(request.tools.map((tool) => tool.name));
    let nextCallIndex = 0;
      let finishReason: ProviderFinishReason = "stop";
      let sawDone = false;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let cachedTokens: number | undefined;
    let lease: ProviderResponseLease | undefined;
    try {
      const { system, contents } = geminiContents(request, names);
      const generationConfig: Record<string, unknown> = {};
      if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
      if (request.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = request.maxOutputTokens;
      if (request.responseFormat === "json") generationConfig.responseMimeType = "application/json";
      const thinkingConfig = geminiThinkingConfig(request.reasoningEffort);
      if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
      const body: Record<string, unknown> = {
        contents,
        ...(system !== undefined ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        ...(request.allowToolCalls && request.tools.length ? { tools: geminiTools(request.tools, names) } : {}),
        ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
      };
      const path = `models/${request.model}:streamGenerateContent?alt=sse`;
      lease = await providerRequest(
        this.endpoint,
        path,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream, application/json", ...this.authHeaders() },
          body: JSON.stringify(body),
          timeoutMs: options.timeoutMs ?? this.timeoutMs,
        },
        options.signal,
        this.fetchImpl,
      );
      const response = lease.response;
      if (!response.ok) {
        yield { type: "error", error: await providerErrorFromResponse(response, lease.signal) };
        yield { type: "completed", finishReason: "content-filter" };
        return;
      }
      if (!response.body) {
        yield { type: "error", error: createAgentError({ code: "PROVIDER_ERROR", message: "The provider returned no response stream.", retryable: true }) };
        yield { type: "completed", finishReason: "content-filter" };
        return;
      }

      yield { type: "response_started", responseId: request.requestId };
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          const chunk = await awaitAbortable(reader.read(), lease.signal);
          buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: !chunk.done });
          if (buffer.length > maximumSseLineBytes) throw new Error("The provider stream frame exceeded the safety limit.");
          const decoded = linesFrom(buffer, chunk.done);
          buffer = decoded.remaining;
          for (const line of decoded.lines) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload) continue;
            // The [DONE] marker terminates the stream. Some deployments do not
            // close the underlying connection after it, so waiting for EOF
            // would stall until the request timeout fires.
            if (payload === "[DONE]") {
              sawDone = true;
              break;
            }
            let event: Record<string, unknown>;
            try {
              event = asRecord(JSON.parse(payload) as unknown) ?? {};
            } catch {
              throw new Error("The provider returned invalid stream JSON.");
            }
            const usage = usageFrom(event.usageMetadata);
            if (usage) {
              if (usage.inputTokens !== undefined) inputTokens = usage.inputTokens;
              if (usage.outputTokens !== undefined) outputTokens = usage.outputTokens;
              if (usage.cachedInputTokens !== undefined) cachedTokens = usage.cachedInputTokens;
            }
            const candidate = Array.isArray(event.candidates) ? asRecord(event.candidates[0]) : undefined;
            const content = asRecord(candidate?.content);
            const parts = Array.isArray(content?.parts) ? content.parts : [];
            for (const partValue of parts) {
              const part = asRecord(partValue);
              if (!part) continue;
              if (typeof part.text === "string" && part.text) {
                yield { type: part.thought === true ? "reasoning_delta" : "text_delta", delta: part.text };
              } else if (part.functionCall) {
                const call = asRecord(part.functionCall);
                if (call && typeof call.name === "string" && call.name) {
                  // Admissibility has to be decided before serialization: the
                  // byte budget can only be measured on a string that the
                  // engine managed to produce at all.
                  const argsText = safeStringifyJson(call.args ?? {});
                  if (argsText === undefined) {
                    yield { type: "error", error: unsafeToolArgumentsError() };
                    yield { type: "completed", finishReason: "content-filter" };
                    return;
                  }
                  if (argsText.length > maximumToolArgumentsBytes) {
                    throw new Error("Tool call arguments exceeded the provider safety limit.");
                  }
                  const thoughtSignature = boundedThoughtSignature(part.thoughtSignature);
                  functionCalls.set(nextCallIndex, {
                    name: names.fromWire(call.name),
                    args: argsText,
                    ...(thoughtSignature ? { thoughtSignature } : {}),
                  });
                  nextCallIndex += 1;
                }
              }
            }
            if (typeof candidate?.finishReason === "string") {
              const reason = candidate.finishReason;
              finishReason = reason === "STOP" ? "stop"
                : reason === "MAX_TOKENS" ? "length"
                  : reason === "FUNCTION_CALL" ? "tool-calls"
                    : "content-filter";
            }
          }
          if (chunk.done || sawDone) break;
        }
        if (sawDone) await reader.cancel().catch(() => undefined);
      } finally {
        reader.releaseLock();
      }

      const completedCalls: ToolCall[] = [];
      for (const [index, call] of functionCalls) {
        let input: unknown = {};
        try {
          input = call.args ? JSON.parse(call.args) as unknown : {};
        } catch {
          // The model emitted malformed tool JSON; keep an empty payload.
        }
        completedCalls.push({
          id: `gemini-${index}-${call.name}`,
          toolName: call.name,
          input,
          requestedAt: new Date().toISOString(),
          ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
        });
      }
      const usage: ProviderTokenUsage = {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(inputTokens !== undefined && outputTokens !== undefined ? { totalTokens: inputTokens + outputTokens } : {}),
        ...(cachedTokens !== undefined ? { cachedInputTokens: cachedTokens } : {}),
      };
      yield* streamCompletionEvents(completedCalls, finishReason, completedCalls.length > 0, usage);
    } catch (error) {
      yield* streamFailureEvents(error, { signal: options.signal, timedOut: lease?.timedOut() });
    } finally {
      lease?.release();
    }
  }

  private authHeaders(): Record<string, string> {
    return this.apiKey ? { "x-goog-api-key": this.apiKey } : {};
  }
}
