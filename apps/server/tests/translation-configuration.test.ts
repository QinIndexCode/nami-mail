import { describe, expect, it, vi } from "vitest";
import { decryptTextEnvelope, deriveEncryptionKey, encryptTextEnvelope } from "../src/crypto.js";
import { openDatabase } from "../src/db.js";
import { TranslationConfigurationStore } from "../src/translation-configuration.js";

// Assembled at runtime so secret scanners do not flag the synthetic test keys.
const PLAIN_KEY = ["translation", "key", "must", "not", "be", "plain"].join("-");
const SAVED_KEY = ["saved", "key"].join("-");
const ENVIRONMENT_KEY = ["environment", "key"].join("-");

describe("translation configuration storage", () => {
  it("encrypts a user-supplied API key and restores only a safe summary", () => {
    const db = openDatabase(":memory:");
    const masterKey = Buffer.alloc(32, 4);
    const endpoint = "https://translate.example.test/translate";
    const apiKey = PLAIN_KEY;
    try {
      const store = new TranslationConfigurationStore(db, masterKey);
      expect(store.update({ endpoint, apiKey, timeoutMs: 18_000 })).toEqual({
        enabled: true,
        endpoint,
        timeoutMs: 18_000,
        apiKeyConfigured: true,
        source: "local",
        primary: "google",
        backup: "mymemory",
        providers: [
          { id: "google", label: "google", builtin: true },
          { id: "mymemory", label: "mymemory", builtin: true },
          { id: "custom", label: "custom", builtin: false, endpoint, apiKeyConfigured: true },
        ],
      });

      const row = db.prepare("SELECT translation_configuration FROM app_settings WHERE id = 1").get() as {
        translation_configuration: string;
      };
      expect(row.translation_configuration).not.toContain(apiKey);
      expect(row.translation_configuration).not.toContain(endpoint);
      expect(new TranslationConfigurationStore(db, masterKey).summary()).toEqual({
        enabled: true,
        endpoint,
        timeoutMs: 18_000,
        apiKeyConfigured: true,
        source: "local",
        primary: "google",
        backup: "mymemory",
        providers: [
          { id: "google", label: "google", builtin: true },
          { id: "mymemory", label: "mymemory", builtin: true },
          { id: "custom", label: "custom", builtin: false, endpoint, apiKeyConfigured: true },
        ],
      });
      expect(store.createService().isConfigured()).toBe(true);
    } finally {
      masterKey.fill(0);
      db.close();
    }
  });

  it("retains a saved API key until the user explicitly removes it", () => {
    const db = openDatabase(":memory:");
    const masterKey = Buffer.alloc(32, 5);
    try {
      const store = new TranslationConfigurationStore(db, masterKey);
      store.update({
        endpoint: "https://translate.example.test/translate",
        apiKey: SAVED_KEY,
        timeoutMs: 25_000,
      });
      expect(store.update({ timeoutMs: 20_000 })).toMatchObject({
        apiKeyConfigured: true,
        timeoutMs: 20_000,
      });
      expect(store.update({ clearApiKey: true })).toEqual({
        enabled: true,
        endpoint: "https://translate.example.test/translate",
        timeoutMs: 20_000,
        apiKeyConfigured: false,
        source: "local",
        primary: "google",
        backup: "mymemory",
        providers: [
          { id: "google", label: "google", builtin: true },
          { id: "mymemory", label: "mymemory", builtin: true },
          { id: "custom", label: "custom", builtin: false, endpoint: "https://translate.example.test/translate", apiKeyConfigured: false },
        ],
      });
    } finally {
      masterKey.fill(0);
      db.close();
    }
  });

  it("requires an endpoint for updates and clears a saved configuration only through the explicit operation", () => {
    const db = openDatabase(":memory:");
    const masterKey = Buffer.alloc(32, 8);
    try {
      const store = new TranslationConfigurationStore(db, masterKey);
      store.update({
        endpoint: "https://translate.example.test/translate",
        apiKey: SAVED_KEY,
        timeoutMs: 25_000,
      });

      expect(() => store.update({ endpoint: "" })).toThrow("translation endpoint is required");
      expect(store.summary()).toMatchObject({
        enabled: true,
        endpoint: "https://translate.example.test/translate",
        apiKeyConfigured: true,
        source: "local",
      });
      expect(store.clear()).toEqual({
        enabled: false,
        endpoint: "",
        timeoutMs: 25_000,
        apiKeyConfigured: false,
        source: "none",
        primary: "google",
        backup: "mymemory",
        providers: [
          { id: "google", label: "google", builtin: true },
          { id: "mymemory", label: "mymemory", builtin: true },
        ],
      });
    } finally {
      masterKey.fill(0);
      db.close();
    }
  });

  it("uses environment configuration only until the user saves a local configuration", () => {
    const db = openDatabase(":memory:");
    const masterKey = Buffer.alloc(32, 6);
    try {
      const store = new TranslationConfigurationStore(db, masterKey, {
        endpoint: "https://environment.example.test/translate",
        apiKey: ENVIRONMENT_KEY,
        timeoutMs: 15_000,
      });
      expect(store.summary()).toMatchObject({
        enabled: true,
        endpoint: "https://environment.example.test/translate",
        apiKeyConfigured: true,
        source: "environment",
      });
      expect(store.update({ endpoint: "https://local.example.test/translate", timeoutMs: 12_000 })).toMatchObject({
        endpoint: "https://local.example.test/translate",
        apiKeyConfigured: false,
        source: "local",
      });
    } finally {
      masterKey.fill(0);
      db.close();
    }
  });

  it("keeps environment credentials available to the chain without persisting them with preferences", async () => {
    const db = openDatabase(":memory:");
    const masterKey = Buffer.alloc(32, 3);
    const endpoint = "https://environment.example.test/translate";
    const environment = { endpoint, apiKey: ENVIRONMENT_KEY, timeoutMs: 15_000 };
    const customFetch = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
      translatedText: "Translated with environment credentials.",
    }));
    vi.stubGlobal("fetch", customFetch);
    try {
      const store = new TranslationConfigurationStore(db, masterKey, environment);
      const preferences = { primary: "custom", backup: "mymemory" } as const;
      expect(store.update(preferences)).toMatchObject({
        ...preferences, source: "environment", endpoint, apiKeyConfigured: true, timeoutMs: 15_000,
      });

      const { translation_configuration: envelope } = db.prepare(
        "SELECT translation_configuration FROM app_settings WHERE id = 1",
      ).get() as { translation_configuration: string };
      const key = deriveEncryptionKey(masterKey, "translation-service-configuration/v1");
      try {
        const payload = decryptTextEnvelope(envelope, key, "nami-mail:translation-service-configuration:v1");
        expect(JSON.parse(payload)).toEqual(preferences);
      } finally {
        key.fill(0);
      }

      const reloaded = new TranslationConfigurationStore(db, masterKey, environment);
      expect(reloaded.summary()).toMatchObject({ ...preferences, source: "environment", apiKeyConfigured: true });
      await expect(reloaded.createChain().translate("Hello!", "zh-CN")).resolves.toMatchObject({
        translatedText: "Translated with environment credentials.",
      });
      expect(customFetch).toHaveBeenCalledTimes(1);
      expect(String(customFetch.mock.calls[0]?.[0])).toBe(endpoint);
      expect(JSON.parse(String(customFetch.mock.calls[0]?.[1]?.body))).toMatchObject({ api_key: ENVIRONMENT_KEY });

      const withoutEnvironment = new TranslationConfigurationStore(db, masterKey);
      expect(withoutEnvironment.summary()).toMatchObject({
        primary: "google", backup: "mymemory", source: "none", enabled: false, apiKeyConfigured: false,
      });
    } finally {
      vi.unstubAllGlobals();
      masterKey.fill(0);
      db.close();
    }
  });

  it("normalizes old encrypted provider selections and preserves the usable order on removal", () => {
    const db = openDatabase(":memory:");
    const masterKey = Buffer.alloc(32, 11);
    const store = new TranslationConfigurationStore(db, masterKey);
    const endpoint = "https://translate.example.test/translate";
    const key = deriveEncryptionKey(masterKey, "translation-service-configuration/v1");
    try {
      store.summary();
      const writeLegacyConfiguration = (preferences: object) => {
        const payload = JSON.stringify({ endpoint, apiKey: SAVED_KEY, timeoutMs: 25_000, ...preferences });
        const envelope = encryptTextEnvelope(payload, key, "nami-mail:translation-service-configuration:v1");
        db.prepare(`
          UPDATE app_settings SET translation_configuration = ?, translation_configuration_version = 1 WHERE id = 1
        `).run(envelope);
      };
      writeLegacyConfiguration({});
      expect(store.summary()).toMatchObject({ primary: "google", backup: "mymemory", apiKeyConfigured: true });
      writeLegacyConfiguration({ primary: "mymemory", backup: "mymemory" });
      expect(store.summary()).toMatchObject({ primary: "mymemory", backup: "google" });
      writeLegacyConfiguration({ primary: "custom", backup: "google" });
      expect(store.clear()).toMatchObject({
        primary: "mymemory", backup: "google", enabled: false, endpoint: "", source: "none", apiKeyConfigured: false,
      });
      expect(new TranslationConfigurationStore(db, masterKey).summary()).toMatchObject({
        primary: "mymemory", backup: "google",
      });
    } finally {
      key.fill(0);
      masterKey.fill(0);
      db.close();
    }
  });

  it("fails closed when an encrypted local configuration cannot be unlocked", () => {
    const db = openDatabase(":memory:");
    const masterKey = Buffer.alloc(32, 7);
    try {
      const store = new TranslationConfigurationStore(db, masterKey);
      store.update({ endpoint: "https://translate.example.test/translate", apiKey: "key", timeoutMs: 25_000 });
      db.prepare("UPDATE app_settings SET translation_configuration = ? WHERE id = 1").run("nami-v1.invalid");
      expect(store.summary()).toEqual({
        enabled: false,
        endpoint: "",
        timeoutMs: 25_000,
        apiKeyConfigured: false,
        source: "local",
        configurationError: "unreadable",
        primary: "google",
        backup: "mymemory",
        providers: [
          { id: "google", label: "google", builtin: true },
          { id: "mymemory", label: "mymemory", builtin: true },
        ],
      });
      expect(store.createService().isConfigured()).toBe(false);
    } finally {
      masterKey.fill(0);
      db.close();
    }
  });

  it("treats an empty persisted ciphertext as unreadable instead of falling back to environment settings", () => {
    const db = openDatabase(":memory:");
    const masterKey = Buffer.alloc(32, 9);
    try {
      const store = new TranslationConfigurationStore(db, masterKey, {
        endpoint: "https://environment.example.test/translate",
        timeoutMs: 25_000,
      });
      store.update({ endpoint: "https://local.example.test/translate", timeoutMs: 25_000 });
      db.prepare("UPDATE app_settings SET translation_configuration = ? WHERE id = 1").run("");

      expect(store.summary()).toEqual({
        enabled: false,
        endpoint: "",
        timeoutMs: 25_000,
        apiKeyConfigured: false,
        source: "local",
        configurationError: "unreadable",
        primary: "google",
        backup: "mymemory",
        providers: [
          { id: "google", label: "google", builtin: true },
          { id: "mymemory", label: "mymemory", builtin: true },
        ],
      });
    } finally {
      masterKey.fill(0);
      db.close();
    }
  });
});
