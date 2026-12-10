import { randomUUID } from "node:crypto";
import { isLoopbackHostname } from "../endpoint-guard.js";
import {
  agentProviderKindRoles,
  createAgentError,
  isAgentProviderKind,
  modelInputModalitiesSchema,
  providerHealthSchema,
  type AgentProviderKind,
  type AgentProviderRole,
  type AgentProviderSummary,
  type LlmProvider,
  type ModelInputModalities,
  type ProviderCapabilities,
  type ProviderHealth,
} from "@nami/agent-contracts";
import type { DatabaseHandle } from "../db.js";
import { canonicalAgentJson, AGENT_STORE_CRYPTO_VERSION, decryptRootAgentRecord, encryptRootAgentRecord } from "./store-crypto.js";
import { AnthropicMessagesProvider } from "./anthropic-provider.js";
import { GeminiProvider } from "./gemini-provider.js";
import { OpenAiCompatibleProvider } from "./openai-compatible-provider.js";
import { OpenAiResponsesProvider } from "./openai-responses-provider.js";
import { SystemOneProvider } from "./system-one-provider.js";
import { AgentServiceError, now, requiredText } from "./agent-shared.js";
import { resolveContextBudget } from "./context-budget.js";
import { SiwcInferenceError, SiwcInferenceProvider } from "./siwc/inference.js";
import { SIWC_DYNAMIC_CLIENT_ID, SIWC_RESOURCE, type ChatGptPlanOAuthService } from "./siwc/oauth.js";

export const providerConfigurationVersion = 1;
const defaultProviderRecordId = "agent-provider-default";

export const defaultModalities: ModelInputModalities = {
  image: false,
  video: false,
  audio: false,
  pdf: false,
};

/**
 * What each transport can serve. The map itself lives in the contract package
 * so the web form and this enforcement point share one source; a kind this
 * build does not know (a row from a newer build) resolves to no roles instead
 * of throwing on every provider request.
 */
export function providerRolesForKind(kind: string): AgentProviderRole[] {
  return isAgentProviderKind(kind) ? [...agentProviderKindRoles[kind]] : [];
}

/** Whether this build has an adapter for the kind at all. */
export function providerKindSupported(kind: string): boolean {
  return isAgentProviderKind(kind);
}

// The provider summary shape is single-sourced in @nami/agent-contracts
// (the web consumes the same type); these re-exports keep the historical
// local names for the rest of the server.
export type { AgentProviderKind, AgentProviderSummary, ModelInputModalities };

export type AgentProviderInput = {
  label: string;
  kind: AgentProviderKind;
  endpoint: string;
  model: string;
  credentialId?: string;
  embeddingModel?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  timeoutMs: number;
  allowCloudMailContent: boolean;
  makeDefault?: boolean;
  /** Omission retains the override on update. Null restores the default. */
  contextWindowTokens?: number | null;
  maxOutputTokens?: number | null;
  modalities?: ModelInputModalities;
};

export type AgentProviderList = {
  items: AgentProviderSummary[];
  defaultProviderId: string | null;
  /** Rows this build can see but cannot interpret; listed so they stay deletable. */
  quarantined: QuarantinedProviderRecord[];
};

export type QuarantinedProviderRecord = {
  id: string;
  reason: "unsupported_version" | "unsupported_crypto_version" | "unreadable";
  /** The payload version when it decrypted but this build does not know it. */
  version: number | null;
};

export type ProviderConfiguration = {
  version: typeof providerConfigurationVersion;
  id: string;
  label: string;
  /**
   * Stored protocol kind. Held as a string, not the write-side union, so a row
   * written by a newer build can still be decrypted, listed and deleted here.
   */
  kind: string;
  endpoint: string;
  model: string;
  credentialId?: string;
  embeddingModel?: string;
  apiKey?: string;
  timeoutMs: number;
  allowCloudMailContent: boolean;
  streaming: boolean;
  modalities?: ModelInputModalities;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  health?: ProviderHealth;
};

export type ProviderRow = {
  provider_id: string;
  encrypted_configuration: string;
  crypto_version: number;
  created_at: string;
  updated_at: string;
};

export type DefaultProviderConfiguration = {
  version: typeof providerConfigurationVersion;
  defaultProviderId: string | null;
};


function normalizeEndpoint(value: string): { endpoint: string; cloud: boolean } {
  let url: URL;
  try {
    url = new URL(requiredText(value, "模型服务地址", 2_048));
  } catch {
    throw new AgentServiceError("INVALID_ARGUMENT", "模型服务地址不是有效 URL。", 400, false);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname))) {
    throw new AgentServiceError("INVALID_ARGUMENT", "模型服务地址必须使用 HTTPS，或指向本机回环 HTTP 服务。", 400, false);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new AgentServiceError("INVALID_ARGUMENT", "模型服务地址不能包含账号、查询参数或片段。", 400, false);
  }
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  return { endpoint: url.toString(), cloud: !isLoopbackHostname(url.hostname) };
}

function providerConfigRecordId(id: string): string {
  return `provider-config:${id}`;
}

function validateContextWindow(value: number): number {
  if (!Number.isInteger(value) || value < 1_000 || value > 2_000_000) {
    throw new AgentServiceError("INVALID_ARGUMENT", "模型上下文窗口必须介于 1,000 和 2,000,000 Tokens 之间。", 400);
  }
  return value;
}

function validateMaxOutput(value: number): number {
  if (!Number.isInteger(value) || value < 256 || value > 64_000) {
    throw new AgentServiceError("INVALID_ARGUMENT", "模型最大输出必须介于 256 和 64,000 Tokens 之间。", 400);
  }
  return value;
}

export function providerSummary(configuration: ProviderConfiguration, credentialAvailable = Boolean(configuration.credentialId)): AgentProviderSummary {
  const cloud = normalizeEndpoint(configuration.endpoint).cloud;
  const plan = configuration.kind === "chatgpt-plan";
  const apiKeyConfigured = !plan && Boolean(configuration.apiKey);
  const supported = providerKindSupported(configuration.kind);
  // A kind this build cannot speak to is never "configured": every call site
  // gates on this flag, and a silent chat request to a decision endpoint is
  // exactly the failure this prevents.
  const configured = supported && Boolean(configuration.model && configuration.endpoint && (plan ? credentialAvailable : !cloud || apiKeyConfigured));
  const modalities = configuration.modalities ?? defaultModalities;
  return {
    id: configuration.id,
    label: configuration.label,
    kind: configuration.kind,
    roles: providerRolesForKind(configuration.kind),
    supported,
    endpoint: configuration.endpoint,
    model: configuration.model,
    ...(plan && configuration.credentialId ? { credentialId: configuration.credentialId } : {}),
    ...(configuration.embeddingModel ? { embeddingModel: configuration.embeddingModel } : {}),
    timeoutMs: configuration.timeoutMs,
    apiKeyConfigured,
    configured,
    cloud,
    cloudContentConsent: cloud && configuration.allowCloudMailContent,
    streaming: configuration.streaming,
    vision: Boolean(modalities.image),
    modalities,
    // Only echo what was actually configured. The real window lives behind
    // the provider's capabilities; filling in 8_192 / 2_048 here made the web
    // form display a value the user never chose and quietly wrote it back on
    // save, which is exactly the hardcoding the budget resolver removes.
    ...(configuration.contextWindowTokens !== undefined ? { contextWindowTokens: configuration.contextWindowTokens } : {}),
    ...(configuration.maxOutputTokens !== undefined ? { maxOutputTokens: configuration.maxOutputTokens } : {}),
    ...(configuration.health ? { health: configuration.health } : {}),
  };
}

/**
 * One parser per stored payload version. A version this build does not know is
 * quarantined by the store instead of failing every other provider.
 */
const providerConfigurationParsers: Record<number, (value: unknown, id: string) => ProviderConfiguration> = {
  1: parseProviderConfigurationV1,
};

function parseProviderConfiguration(value: unknown, id: string): ProviderConfiguration {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentServiceError("INTERNAL", "模型配置无法读取。", 500);
  }
  const version = (value as { version?: unknown }).version;
  const parser = typeof version === "number" ? providerConfigurationParsers[version] : undefined;
  if (!parser) throw new AgentServiceError("INTERNAL", "模型配置版本不受支持。", 500);
  return parser(value, id);
}

function parseProviderConfigurationV1(value: unknown, id: string): ProviderConfiguration {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentServiceError("INTERNAL", "模型配置无法读取。", 500);
  }
  const input = value as Partial<ProviderConfiguration>;
  if (
    input.version !== providerConfigurationVersion
    || input.id !== id
    // Only the shape is checked here. Which kinds exist is a write-side
    // concern (route schema + union); reading must tolerate a kind added by a
    // newer build so the row stays listable and deletable instead of taking
    // every other provider down with it.
    || typeof input.kind !== "string"
    || !input.kind.trim()
    || typeof input.label !== "string"
    || typeof input.endpoint !== "string"
    || typeof input.model !== "string"
    || (input.kind === "chatgpt-plan" && (
      typeof input.credentialId !== "string" || input.endpoint !== SIWC_RESOURCE || input.apiKey !== undefined
    ))
    || (input.embeddingModel !== undefined && typeof input.embeddingModel !== "string")
    || typeof input.timeoutMs !== "number"
    || typeof input.allowCloudMailContent !== "boolean"
    || typeof input.streaming !== "boolean"
    || (input.apiKey !== undefined && typeof input.apiKey !== "string")
    || (input.contextWindowTokens !== undefined && (typeof input.contextWindowTokens !== "number" || !Number.isInteger(input.contextWindowTokens)))
    || (input.maxOutputTokens !== undefined && (typeof input.maxOutputTokens !== "number" || !Number.isInteger(input.maxOutputTokens)))
  ) throw new AgentServiceError("INTERNAL", "模型配置格式无效。", 500);
  const health = input.health === undefined ? undefined : providerHealthSchema.safeParse(input.health);
  if (health && !health.success) throw new AgentServiceError("INTERNAL", "模型连接状态格式无效。", 500);
  const modalitiesResult = input.modalities !== undefined ? modelInputModalitiesSchema.safeParse(input.modalities) : undefined;
  if (modalitiesResult && !modalitiesResult.success) throw new AgentServiceError("INTERNAL", "模型配置格式无效。", 500);
  const modalities = modalitiesResult ? modalitiesResult.data : { ...defaultModalities };
  const endpoint = input.kind === "chatgpt-plan" ? SIWC_RESOURCE : normalizeEndpoint(input.endpoint).endpoint;
  return {
    version: providerConfigurationVersion,
    id,
    label: requiredText(input.label, "模型名称", 128),
    kind: input.kind.trim(),
    endpoint,
    model: requiredText(input.model, "模型标识", 256),
    ...(input.kind === "chatgpt-plan" ? { credentialId: requiredText(input.credentialId ?? "", "ChatGPT 账户", 128) } : {}),
    ...(input.embeddingModel?.trim() ? { embeddingModel: input.embeddingModel.trim() } : {}),
    ...(input.apiKey?.trim() ? { apiKey: input.apiKey.trim() } : {}),
    timeoutMs: validateTimeout(input.timeoutMs),
    allowCloudMailContent: input.allowCloudMailContent,
    streaming: input.streaming,
    modalities,
    ...(input.contextWindowTokens !== undefined ? { contextWindowTokens: validateContextWindow(input.contextWindowTokens) } : {}),
    ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: validateMaxOutput(input.maxOutputTokens) } : {}),
    ...(health?.success ? { health: health.data } : {}),
  };
}

/** The connection state must never survive a change to the checked settings. */
function providerConnectionFingerprint(configuration: ProviderConfiguration): string {
  const { health: _health, ...connection } = configuration;
  return canonicalAgentJson(connection);
}

function validateTimeout(value: number): number {
  if (!Number.isInteger(value) || value < 1_000 || value > 120_000) {
    throw new AgentServiceError("INVALID_ARGUMENT", "模型超时时间必须介于 1 秒和 120 秒之间。", 400);
  }
  return value;
}

class AgentProviderStore {
  constructor(
    private readonly db: DatabaseHandle,
    private readonly masterKey: Buffer,
    private readonly summarize: (configuration: ProviderConfiguration) => AgentProviderSummary,
  ) {}

  private decrypt(id: string, encrypted: string): unknown {
    return JSON.parse(decryptRootAgentRecord(this.masterKey, "agent-provider-config", providerConfigRecordId(id), encrypted)) as unknown;
  }

  private encrypt(id: string, configuration: ProviderConfiguration): string {
    return encryptRootAgentRecord(
      this.masterKey,
      "agent-provider-config",
      providerConfigRecordId(id),
      canonicalAgentJson(configuration),
    );
  }

  private defaultConfiguration(): DefaultProviderConfiguration {
    const row = this.db.prepare(`
      SELECT encrypted_configuration FROM agent_provider_configurations WHERE provider_id = ?
    `).get(defaultProviderRecordId) as Pick<ProviderRow, "encrypted_configuration"> | undefined;
    if (!row) return { version: providerConfigurationVersion, defaultProviderId: null };
    let value: unknown;
    try {
      value = JSON.parse(decryptRootAgentRecord(this.masterKey, "agent-provider-default", defaultProviderRecordId, row.encrypted_configuration)) as unknown;
    } catch {
      throw new AgentServiceError("INTERNAL", "默认模型配置无法读取。", 500);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new AgentServiceError("INTERNAL", "默认模型配置格式无效。", 500);
    }
    const stored = value as Partial<DefaultProviderConfiguration>;
    if (stored.version !== providerConfigurationVersion || (stored.defaultProviderId !== null && typeof stored.defaultProviderId !== "string")) {
      throw new AgentServiceError("INTERNAL", "默认模型配置格式无效。", 500);
    }
    return { version: providerConfigurationVersion, defaultProviderId: stored.defaultProviderId };
  }

  private setDefault(providerId: string | null): void {
    const timestamp = now();
    const configuration: DefaultProviderConfiguration = { version: providerConfigurationVersion, defaultProviderId: providerId };
    const encrypted = encryptRootAgentRecord(
      this.masterKey,
      "agent-provider-default",
      defaultProviderRecordId,
      canonicalAgentJson(configuration),
    );
    this.db.prepare(`
      INSERT INTO agent_provider_configurations (provider_id, encrypted_configuration, crypto_version, created_at, updated_at)
      VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(provider_id) DO UPDATE SET
        encrypted_configuration = excluded.encrypted_configuration,
        crypto_version = excluded.crypto_version,
        updated_at = excluded.updated_at
    `).run(defaultProviderRecordId, encrypted, timestamp, timestamp);
  }

  private inspectRow(row: ProviderRow): { status: "ready"; configuration: ProviderConfiguration }
    | { status: "quarantined"; reason: QuarantinedProviderRecord["reason"]; version: number | null } {
    if (row.crypto_version !== AGENT_STORE_CRYPTO_VERSION) {
      return { status: "quarantined", reason: "unsupported_crypto_version", version: null };
    }
    let value: unknown;
    try {
      value = this.decrypt(row.provider_id, row.encrypted_configuration);
    } catch {
      return { status: "quarantined", reason: "unreadable", version: null };
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { status: "quarantined", reason: "unreadable", version: null };
    }
    const version = (value as { version?: unknown }).version;
    if (typeof version !== "number" || !providerConfigurationParsers[version]) {
      return { status: "quarantined", reason: "unsupported_version", version: typeof version === "number" ? version : null };
    }
    try {
      return { status: "ready", configuration: parseProviderConfiguration(value, row.provider_id) };
    } catch {
      return { status: "quarantined", reason: "unreadable", version };
    }
  }

  get(id: string): ProviderConfiguration | undefined {
    const row = this.db.prepare(`
      SELECT provider_id, encrypted_configuration, crypto_version, created_at, updated_at
      FROM agent_provider_configurations WHERE provider_id = ? AND provider_id <> ?
    `).get(id, defaultProviderRecordId) as ProviderRow | undefined;
    if (!row) return undefined;
    const inspected = this.inspectRow(row);
    if (inspected.status !== "ready") throw new AgentServiceError("INTERNAL", "模型配置无法读取。", 500);
    return inspected.configuration;
  }

  list(): AgentProviderList {
    const rows = this.db.prepare(`
      SELECT provider_id, encrypted_configuration, crypto_version, created_at, updated_at
      FROM agent_provider_configurations
      WHERE provider_id <> ?
      ORDER BY updated_at DESC, provider_id
    `).all(defaultProviderRecordId) as ProviderRow[];
    const items: AgentProviderSummary[] = [];
    const quarantined: QuarantinedProviderRecord[] = [];
    for (const row of rows) {
      const inspected = this.inspectRow(row);
      if (inspected.status === "ready") {
        items.push(this.summarize(inspected.configuration));
      } else {
        quarantined.push({ id: row.provider_id, reason: inspected.reason, version: inspected.version });
      }
    }
    const storedDefaultId = this.defaultConfiguration().defaultProviderId;
    const defaultProvider = items.find((item) => item.id === storedDefaultId);
    const defaultChatCapable = defaultProvider?.roles.includes("chat");
    const unavailableToThisBuild = defaultProvider?.supported === false
      || quarantined.some((item) => item.id === storedDefaultId);
    if (storedDefaultId !== null && !defaultChatCapable && !unavailableToThisBuild) {
      // A missing or decision-only model should not prevent the next chat
      // provider from becoming the default. A record this build can't use
      // can still hold the user's choice for a newer build.
      this.setDefault(null);
    }
    return { items, defaultProviderId: defaultChatCapable ? storedDefaultId : null, quarantined };
  }

  save(input: AgentProviderInput, id = `provider-${randomUUID()}`): AgentProviderSummary {
    const existing = this.get(id);
    const endpoint = normalizeEndpoint(input.endpoint);
    const apiKey = input.apiKey?.trim();
    const plan = input.kind === "chatgpt-plan";
    const contextWindowTokens = input.contextWindowTokens === undefined ? existing?.contextWindowTokens : input.contextWindowTokens ?? undefined;
    const maxOutputTokens = input.maxOutputTokens === undefined ? existing?.maxOutputTokens : input.maxOutputTokens ?? undefined;
    const configuration: ProviderConfiguration = {
      version: providerConfigurationVersion,
      id,
      label: requiredText(input.label, "模型名称", 128),
      kind: input.kind,
      endpoint: plan ? SIWC_RESOURCE : endpoint.endpoint,
      model: requiredText(input.model, "模型标识", 256),
      ...(plan ? { credentialId: requiredText(input.credentialId ?? "", "ChatGPT 账户", 128) } : input.embeddingModel?.trim()
        ? { embeddingModel: input.embeddingModel.trim() }
        : input.clearApiKey
          ? {}
          : existing?.embeddingModel
            ? { embeddingModel: existing.embeddingModel }
            : {}),
      ...(!plan && (apiKey ? { apiKey } : input.clearApiKey ? {} : existing?.apiKey ? { apiKey: existing.apiKey } : {})),
      timeoutMs: validateTimeout(input.timeoutMs),
      allowCloudMailContent: endpoint.cloud && input.kind !== "ollama" && input.allowCloudMailContent,
      streaming: plan || providerRolesForKind(input.kind).includes("chat"),
      modalities: plan ? { ...defaultModalities } : input.modalities ?? existing?.modalities ?? { ...defaultModalities },
      ...(contextWindowTokens !== undefined ? { contextWindowTokens: validateContextWindow(contextWindowTokens) } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens: validateMaxOutput(maxOutputTokens) } : {}),
    };
    const timestamp = now();
    // The default model is what every chat-shaped call site falls back to
    // (assistant, translation, polish, retrieval expansion, reply drafting), so
    // a provider that cannot generate text must never hold that slot.
    const chatCapable = providerRolesForKind(configuration.kind).includes("chat");
    if (input.makeDefault && !chatCapable) {
      throw new AgentServiceError("INVALID_ARGUMENT", "该模型类型不能设为默认模型。", 400, false);
    }
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO agent_provider_configurations (provider_id, encrypted_configuration, crypto_version, created_at, updated_at)
        VALUES (?, ?, 1, ?, ?)
        ON CONFLICT(provider_id) DO UPDATE SET
          encrypted_configuration = excluded.encrypted_configuration,
          crypto_version = excluded.crypto_version,
          updated_at = excluded.updated_at
      `).run(id, this.encrypt(id, configuration), timestamp, timestamp);
      const currentDefault = this.defaultConfiguration().defaultProviderId;
      if (input.makeDefault || (!currentDefault && chatCapable)) this.setDefault(id);
      else if (currentDefault === id && !chatCapable) this.setDefault(null);
    })();
    return this.summarize(configuration);
  }

  saveHealth(id: string, expectedConnectionFingerprint: string, health: ProviderHealth): AgentProviderSummary {
    const current = this.get(id);
    if (!current) throw new AgentServiceError("NOT_FOUND", "模型配置不存在。", 404);
    if (providerConnectionFingerprint(current) !== expectedConnectionFingerprint) {
      throw new AgentServiceError("PROVIDER_CHANGED", "模型配置在连接检查期间已更新，请重新检查。", 409, true);
    }
    const configuration: ProviderConfiguration = { ...current, health };
    const timestamp = now();
    const changed = this.db.prepare(`
      UPDATE agent_provider_configurations
      SET encrypted_configuration = ?, crypto_version = 1, updated_at = ?
      WHERE provider_id = ? AND provider_id <> ?
    `).run(this.encrypt(id, configuration), timestamp, id, defaultProviderRecordId).changes;
    if (!changed) throw new AgentServiceError("NOT_FOUND", "模型配置不存在。", 404);
    return this.summarize(configuration);
  }

  remove(id: string): boolean {
    const result = this.db.transaction(() => {
      const removed = this.db.prepare(`
        DELETE FROM agent_provider_configurations WHERE provider_id = ? AND provider_id <> ?
      `).run(id, defaultProviderRecordId).changes > 0;
      if (removed && this.defaultConfiguration().defaultProviderId === id) this.setDefault(null);
      return removed;
    })();
    return result;
  }
}

/**
 * Provider configuration + resolution, extracted from the agent core. Owns
 * the encrypted store and knows how to build a model transport for a
 * configuration.
 */
export class AgentProviderService {
  private readonly store: AgentProviderStore;

  constructor(
    db: DatabaseHandle,
    masterKey: Buffer,
    private readonly siwc?: { oauth: ChatGptPlanOAuthService; fetchImpl?: typeof globalThis.fetch },
  ) {
    this.store = new AgentProviderStore(db, masterKey, (configuration) => this.summary(configuration));
  }

  summary(configuration: ProviderConfiguration): AgentProviderSummary {
    if (configuration.kind !== "chatgpt-plan") return providerSummary(configuration);
    return providerSummary(configuration, this.hasUsablePlanCredential(configuration.credentialId));
  }

  list(): AgentProviderList {
    return this.store.list();
  }

  get(id: string): ProviderConfiguration | undefined {
    return this.store.get(id);
  }

  save(input: AgentProviderInput, id = `provider-${randomUUID()}`): AgentProviderSummary {
    this.validatePlanBinding(input);
    return this.store.save(input, id);
  }

  update(id: string, input: AgentProviderInput): AgentProviderSummary {
    if (!this.store.get(id)) throw new AgentServiceError("NOT_FOUND", "模型配置不存在。", 404);
    return this.save(input, id);
  }

  private validatePlanBinding(input: AgentProviderInput): void {
    if (input.kind !== "chatgpt-plan") return;
    if (input.endpoint !== SIWC_RESOURCE || input.apiKey !== undefined || input.clearApiKey !== undefined || input.embeddingModel !== undefined) {
      throw new AgentServiceError("INVALID_ARGUMENT", "ChatGPT 方案使用已连接账户与固定服务地址。", 400);
    }
    if (!this.hasUsablePlanCredential(input.credentialId)) {
      throw new AgentServiceError("NOT_FOUND", "ChatGPT 账户不存在或需要重新连接。", 404);
    }
  }

  private hasUsablePlanCredential(id: string | undefined): boolean {
    if (!id) return false;
    const credential = this.siwc?.oauth.list().find((item) => item.id === id);
    return !!credential && credential.clientId !== SIWC_DYNAMIC_CLIENT_ID
      && (credential.status === "ready" || credential.status === "expiring");
  }

  async check(id: string, signal?: AbortSignal): Promise<AgentProviderSummary> {
    const providerId = requiredText(id, "模型", 128);
    const configuration = this.store.get(providerId);
    if (!configuration) throw new AgentServiceError("NOT_FOUND", "模型配置不存在。", 404);
    // Adapter support is reported before the configured gate: "this build
    // cannot speak to that kind" is a different answer from "your settings are
    // incomplete", and the generic message would send the user hunting through
    // fields that are actually fine.
    const adapter = this.adapterFor(configuration);
    if (!adapter) {
      throw new AgentServiceError("NOT_SUPPORTED", "当前版本不支持该模型接入类型。", 422, false);
    }
    if (!this.summary(configuration).configured) {
      const message = configuration.kind === "chatgpt-plan"
        ? "ChatGPT 账户不可用。请重新连接该账户。"
        : "模型配置尚未完成。请检查地址、模型名称和 API Key。";
      throw new AgentServiceError("PROVIDER_AUTH_FAILED", message, 422, false);
    }
    const fingerprint = providerConnectionFingerprint(configuration);
    // A connection probe only needs to confirm the service answers; cap the
    // wait like the MCP check does so a dead endpoint reports back quickly
    // instead of riding out the configured (up to 2 min) request timeout.
    const health = await adapter.healthCheck({ signal, timeoutMs: Math.min(configuration.timeoutMs, 15_000), mode: "interactive" });
    if (signal?.aborted) throw new AgentServiceError("CANCELLED", "模型连接检查已取消。", 499, true);
    return this.store.saveHealth(configuration.id, fingerprint, health);
  }

  remove(id: string): boolean {
    return this.store.remove(id);
  }

  /**
   * The one place a configuration becomes a transport. Returns `undefined` for
   * a kind this build has no adapter for — the previous fallback handed such
   * rows to the OpenAI-compatible client, which turned an unsupported provider
   * into a stream of failed chat requests against the wrong endpoint.
   */
  /**
   * The transport's declared capability, used by `resolveContextBudget` when
   * the user did not configure a window. A capability probe is a pure getter
   * on every adapter, but a malformed/unsupported row must never take a run
   * down: any failure resolves to `undefined` and the resolver falls back.
   */
  async capabilitiesFor(configuration: ProviderConfiguration): Promise<ProviderCapabilities | undefined> {
    const adapter = this.adapterFor(configuration);
    if (!adapter) return undefined;
    try {
      return await adapter.getCapabilities();
    } catch {
      return undefined;
    }
  }

  /**
   * Configured → provider capability → repository fallback. The probe is
   * skipped when the user configured a window: a configured value wins, and
   * skipping keeps a malformed row from being constructed just to read it.
   */
  async contextBudgetFor(configuration: ProviderConfiguration): Promise<{
    contextWindow: number;
    maxOutputTokens: number;
  }> {
    const capability = configuration.contextWindowTokens === undefined || configuration.maxOutputTokens === undefined
      ? await this.capabilitiesFor(configuration)
      : undefined;
    return resolveContextBudget({
      configuredContextWindow: configuration.contextWindowTokens,
      configuredMaxOutputTokens: configuration.maxOutputTokens,
      capability,
    });
  }

  adapterFor(configuration: ProviderConfiguration): LlmProvider | undefined {
    if (configuration.kind === "chatgpt-plan") {
      const { credentialId } = configuration;
      const siwc = this.siwc;
      if (!credentialId || !siwc) return undefined;
      return new SiwcInferenceProvider({
        id: configuration.id,
        timeoutMs: configuration.timeoutMs,
        contextWindow: configuration.contextWindowTokens,
        fetchImpl: siwc.fetchImpl,
        getAccessToken: (_signal, mode) => {
          if (mode !== "interactive") {
            throw new SiwcInferenceError(createAgentError({
              code: "PERMISSION_DENIED",
              message: "This ChatGPT plan model is available for manual chat only.",
              retryable: false,
            }), 403);
          }
          return siwc.oauth.accessTokenForRequest(credentialId, mode);
        },
      });
    }
    const options = {
      id: configuration.id,
      endpoint: configuration.endpoint,
      ...(configuration.apiKey ? { apiKey: configuration.apiKey } : {}),
      timeoutMs: configuration.timeoutMs,
      // Only forward an explicitly configured window. Passing a repository
      // default here would shadow the transport's own kind default and make
      // the "capability" branch of resolveContextBudget unreachable.
      ...(configuration.contextWindowTokens !== undefined
        ? { contextWindow: configuration.contextWindowTokens }
        : {}),
      ...(configuration.maxOutputTokens !== undefined
        ? { maxOutputTokens: configuration.maxOutputTokens }
        : {}),
    };
    if (configuration.kind === "anthropic") return new AnthropicMessagesProvider(options);
    if (configuration.kind === "gemini") return new GeminiProvider(options);
    if (configuration.kind === "openai-responses") return new OpenAiResponsesProvider(options);
    if (configuration.kind === "openai-compatible" || configuration.kind === "ollama") {
      return new OpenAiCompatibleProvider({ ...options, kind: configuration.kind });
    }
    if (configuration.kind === "system-one") {
      return new SystemOneProvider({ ...options, model: configuration.model });
    }
    return undefined;
  }
}
