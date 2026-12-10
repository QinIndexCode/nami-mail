import { BuiltinTranslationChain } from "./builtin-translation.js";
import { decryptTextEnvelope, deriveEncryptionKey, encryptTextEnvelope } from "./crypto.js";
import type { DatabaseHandle } from "./db.js";
import { getAppSettings } from "./settings.js";
import { TranslationService, TranslationServiceError, type TranslationServiceOptions } from "./translation.js";

const configurationCryptoVersion = 1;
const configurationKeyPurpose = "translation-service-configuration/v1";
const configurationAad = "nami-mail:translation-service-configuration:v1";
const minimumTimeoutMs = 1_000;
const maximumTimeoutMs = 60_000;
const defaultTimeoutMs = 25_000;

export type TranslationConfigurationSource = "environment" | "local" | "none";

export type TranslationProviderId = "google" | "mymemory" | "custom";

export type TranslationProviderSummary = {
  id: TranslationProviderId;
  /** A user-facing label for the provider (localized on the client). */
  label: string;
  /** Whether this provider is built in (google/mymemory) or user-added. */
  builtin: boolean;
  /** Custom providers expose the endpoint; built-ins never do. */
  endpoint?: string;
  apiKeyConfigured?: boolean;
};

export type TranslationConfigurationSummary = {
  enabled: boolean;
  endpoint: string;
  timeoutMs: number;
  apiKeyConfigured: boolean;
  source: TranslationConfigurationSource;
  /** Id of the primary translation provider (defaults to "google"). */
  primary: TranslationProviderId;
  /** Id of the backup translation provider (defaults to "mymemory"). */
  backup: TranslationProviderId;
  /** All selectable providers, built-in + user-added. */
  providers: TranslationProviderSummary[];
  configurationError?: "invalid" | "unreadable";
};

export type TranslationConfigurationPatch = {
  endpoint?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  timeoutMs?: number;
  primary?: TranslationProviderId;
  backup?: TranslationProviderId;
  /** Removes the local custom service. */
  clearEndpoint?: boolean;
};

type ProviderPreferences = {
  primary: TranslationProviderId;
  backup: TranslationProviderId;
};

type CustomTranslationOptions = { endpoint: string; apiKey?: string; timeoutMs: number };
type StoredCustomOptions = CustomTranslationOptions | { endpoint?: never };
type PersistedTranslationConfiguration = ProviderPreferences & StoredCustomOptions;

type StoredConfigurationRow = {
  translation_configuration: string | null;
  translation_configuration_version: number;
};

type ResolvedTranslationConfiguration = ProviderPreferences & {
  source: TranslationConfigurationSource;
  options?: CustomTranslationOptions;
  configurationError?: "invalid" | "unreadable";
};

const BUILTIN_PROVIDERS: Array<TranslationProviderSummary> = [
  { id: "google", label: "google", builtin: true },
  { id: "mymemory", label: "mymemory", builtin: true },
];

function withConfigurationKey<T>(masterKey: Buffer, callback: (key: Buffer) => T): T {
  const key = deriveEncryptionKey(masterKey, configurationKeyPurpose);
  try {
    return callback(key);
  } finally {
    key.fill(0);
  }
}

function timeoutValue(value: unknown): number | undefined {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= minimumTimeoutMs
    && value <= maximumTimeoutMs
    ? value
    : undefined;
}

function normalizeOptions(options: TranslationServiceOptions): CustomTranslationOptions {
  const endpoint = options.endpoint?.trim() ?? "";
  const apiKey = options.apiKey?.trim() || undefined;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  if (!timeoutValue(timeoutMs)) {
    throw new TranslationServiceError("translation_not_configured", "The translation timeout is invalid.");
  }
  if (!endpoint) {
    throw new TranslationServiceError("translation_not_configured", "The translation endpoint is required.");
  }

  const service = new TranslationService({ endpoint, apiKey, timeoutMs });
  const issue = service.configurationIssue();
  if (issue) throw issue;
  if (!service.isConfigured()) {
    throw new TranslationServiceError("translation_not_configured", "The translation service is not configured.");
  }
  return { endpoint, ...(apiKey ? { apiKey } : {}), timeoutMs };
}

function providerIdValue(value: unknown): TranslationProviderId | undefined {
  return value === "google" || value === "mymemory" || value === "custom" ? value : undefined;
}

function normalizedPreferences(preferences: Partial<ProviderPreferences>, hasCustom: boolean): ProviderPreferences {
  const available = (id: TranslationProviderId | undefined): id is TranslationProviderId =>
    id !== undefined && (id !== "custom" || hasCustom);
  const primary = available(preferences.primary)
    ? preferences.primary
    : preferences.backup === "google" ? "mymemory" : "google";
  const backup = available(preferences.backup) && preferences.backup !== primary
    ? preferences.backup
    : primary === "mymemory" ? "google" : "mymemory";
  return { primary, backup };
}

function updatedPreferences(
  current: ProviderPreferences, patch: TranslationConfigurationPatch, hasCustom: boolean,
): ProviderPreferences {
  const primary = patch.primary ?? current.primary;
  const backup = patch.backup ?? current.backup;
  if (primary === backup) {
    throw new TranslationServiceError("translation_not_configured", "Translation providers must be distinct.");
  }
  if (!hasCustom && (primary === "custom" || backup === "custom")) {
    throw new TranslationServiceError("translation_not_configured", "A custom translation provider requires an endpoint.");
  }
  return { primary, backup };
}

function parsePersistedConfiguration(payload: string): Partial<ProviderPreferences> & StoredCustomOptions {
  const value = JSON.parse(payload) as Partial<ProviderPreferences & CustomTranslationOptions>;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Translation configuration is not an object.");
  }
  const preferences = { primary: providerIdValue(value.primary), backup: providerIdValue(value.backup) };
  const hasPreferences = preferences.primary !== undefined || preferences.backup !== undefined;
  if (hasPreferences && value.endpoint === undefined && value.timeoutMs === undefined && value.apiKey === undefined) {
    return preferences;
  }
  if (typeof value.endpoint !== "string" || typeof value.timeoutMs !== "number") {
    throw new Error("Translation configuration is incomplete.");
  }
  if (value.apiKey !== undefined && typeof value.apiKey !== "string") {
    throw new Error("Translation API key is invalid.");
  }
  const base = normalizeOptions({
    endpoint: value.endpoint,
    ...(value.apiKey ? { apiKey: value.apiKey } : {}),
    timeoutMs: value.timeoutMs,
  });
  return { ...base, ...preferences };
}

function publicSummary(resolved: ResolvedTranslationConfiguration): TranslationConfigurationSummary {
  const endpoint = resolved.options?.endpoint?.trim() ?? "";
  const custom = endpoint
    ? [{ id: "custom" as const, label: "custom", builtin: false, endpoint, apiKeyConfigured: Boolean(resolved.options?.apiKey) }]
    : [];
  return {
    enabled: Boolean(endpoint) && !resolved.configurationError,
    endpoint,
    timeoutMs: resolved.options?.timeoutMs ?? defaultTimeoutMs,
    apiKeyConfigured: Boolean(resolved.options?.apiKey),
    source: resolved.source,
    primary: resolved.primary,
    backup: resolved.backup,
    providers: [...BUILTIN_PROVIDERS, ...custom],
    ...(resolved.configurationError ? { configurationError: resolved.configurationError } : {}),
  };
}

/**
 * Stores user-entered translation settings in the already encrypted local
 * database. On Windows, that database key is wrapped by Electron DPAPI.
 */
export class TranslationConfigurationStore {
  constructor(
    private readonly db: DatabaseHandle,
    private readonly masterKey: Buffer,
    private readonly environmentOptions: TranslationServiceOptions = {},
  ) {}

  private storedRow(): StoredConfigurationRow {
    getAppSettings(this.db);
    return this.db.prepare(`
      SELECT translation_configuration, translation_configuration_version
      FROM app_settings WHERE id = 1
    `).get() as StoredConfigurationRow;
  }

  private environmentResolution(preferences: Partial<ProviderPreferences> = {}): ResolvedTranslationConfiguration {
    if (!this.environmentOptions.endpoint?.trim()) {
      return { source: "none", ...normalizedPreferences(preferences, false) };
    }
    try {
      return {
        source: "environment",
        options: normalizeOptions(this.environmentOptions),
        ...normalizedPreferences(preferences, true),
      };
    } catch {
      return { source: "environment", configurationError: "invalid", ...normalizedPreferences(preferences, false) };
    }
  }

  private resolve(): ResolvedTranslationConfiguration {
    const row = this.storedRow();
    if (row.translation_configuration === null) return this.environmentResolution();
    if (row.translation_configuration_version !== configurationCryptoVersion) {
      return { source: "local", configurationError: "unreadable", primary: "google", backup: "mymemory" };
    }
    try {
      const configuration = withConfigurationKey(this.masterKey, (key) =>
        parsePersistedConfiguration(decryptTextEnvelope(row.translation_configuration!, key, configurationAad)),
      );
      const { primary, backup, ...options } = configuration;
      const preferences = { primary, backup };
      if (options.endpoint === undefined) return this.environmentResolution(preferences);
      return { source: "local", options, ...normalizedPreferences(preferences, true) };
    } catch {
      return { source: "local", configurationError: "unreadable", primary: "google", backup: "mymemory" };
    }
  }

  summary(): TranslationConfigurationSummary {
    return publicSummary(this.resolve());
  }

  createService(): TranslationService {
    return new TranslationService(this.resolve().options);
  }

  createChain(): BuiltinTranslationChain {
    const { primary, backup, options } = this.resolve();
    return new BuiltinTranslationChain(primary, backup, options);
  }

  clear(): TranslationConfigurationSummary {
    return this.removeLocalService(this.resolve(), {});
  }

  private removeLocalService(
    resolved: ResolvedTranslationConfiguration, patch: TranslationConfigurationPatch,
  ): TranslationConfigurationSummary {
    const environment = this.environmentResolution(resolved);
    const preferences = updatedPreferences(environment, patch, Boolean(environment.options));
    const useDefaultOrder = preferences.primary === "google" && preferences.backup === "mymemory";
    return this.save(useDefaultOrder ? null : preferences);
  }

  update(patch: TranslationConfigurationPatch): TranslationConfigurationSummary {
    const resolved = this.resolve();
    if (patch.clearEndpoint) {
      return this.removeLocalService(resolved, patch);
    }

    const localOptions = resolved.source === "local" ? resolved.options : undefined;
    const editsService = patch.endpoint !== undefined || patch.apiKey !== undefined
      || patch.clearApiKey === true || patch.timeoutMs !== undefined;
    if (!editsService) {
      if (resolved.configurationError === "unreadable") {
        throw new TranslationServiceError("translation_not_configured", "The local translation configuration is unreadable.");
      }
      const preferences = updatedPreferences(resolved, patch, Boolean(resolved.options));
      return this.save(localOptions ? { ...localOptions, ...preferences } : preferences);
    }

    const current = resolved.options ?? this.environmentOptions;
    const endpoint = patch.endpoint ?? current.endpoint;
    // Environment credentials stay in the process even when local settings override the endpoint.
    const apiKey = patch.clearApiKey
      ? undefined
      : patch.apiKey ?? localOptions?.apiKey;
    const options = normalizeOptions({ endpoint, apiKey, timeoutMs: patch.timeoutMs ?? current.timeoutMs });
    const preferences = updatedPreferences(resolved, patch, true);
    return this.save({ ...options, ...preferences });
  }

  private save(configuration: PersistedTranslationConfiguration | null): TranslationConfigurationSummary {
    const encrypted = configuration && withConfigurationKey(this.masterKey, (key) =>
      encryptTextEnvelope(JSON.stringify(configuration), key, configurationAad),
    );
    this.db.prepare(`
      UPDATE app_settings
      SET translation_configuration = ?, translation_configuration_version = ?
      WHERE id = 1
    `).run(encrypted, configuration ? configurationCryptoVersion : 0);
    return this.summary();
  }
}
