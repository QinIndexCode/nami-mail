import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db.js";
import { AccountLifecycleStore } from "../src/agent/lifecycle.js";
import { applyAgentStoreSchema } from "../src/agent/schema.js";
import { AgentService } from "../src/agent-service.js";
import { AgentSourceEventOutbox } from "../src/agent/source-events.js";
import { decryptRootAgentRecord, encryptRootAgentRecord } from "../src/agent/store-crypto.js";
import { providerKindSupported, providerRolesForKind } from "../src/agent/provider-service.js";
import { ChatGptPlanCredentialStore } from "../src/agent/siwc/credential-store.js";
import { ChatGptPlanOAuthService, SIWC_ISSUER, SIWC_RESOURCE, SIWC_SCOPES } from "../src/agent/siwc/oauth.js";

/**
 * Rows written by a newer build (unknown kinds) and decision-only kinds must
 * degrade gracefully: listable, deletable, never silently usable as chat.
 */

const timestamp = "2026-08-10T10:00:00.000Z";
// Assembled at runtime so secret scanners do not flag the synthetic test value.
const STORED_API_KEY = ["stored", "key"].join("-");

function createTestService() {
  const db = openDatabase(":memory:");
  const masterKey = randomBytes(32);
  applyAgentStoreSchema(db, timestamp);
  const lifecycle = new AccountLifecycleStore(db, masterKey);
  const sourceEvents = new AgentSourceEventOutbox(db, masterKey, lifecycle);
  const service = new AgentService({ db, masterKey, lifecycle, sourceEvents });
  return { db, masterKey, service };
}

function insertRawConfiguration(db: ReturnType<typeof openDatabase>, masterKey: Buffer, configuration: Record<string, unknown>, id: string): void {
  const encrypted = encryptRootAgentRecord(
    masterKey,
    "agent-provider-config",
    `provider-config:${id}`,
    JSON.stringify(configuration),
  );
  db.prepare(`
    INSERT INTO agent_provider_configurations (provider_id, encrypted_configuration, crypto_version, created_at, updated_at)
    VALUES (?, ?, 1, ?, ?)
  `).run(id, encrypted, timestamp, timestamp);
}

function rawConfiguration(id: string, kind: string): Record<string, unknown> {
  return {
    version: 1,
    id,
    label: "Future model",
    kind,
    endpoint: "https://api.example.test/v1/",
    model: "future-model",
    timeoutMs: 30_000,
    allowCloudMailContent: true,
    streaming: false,
    apiKey: STORED_API_KEY,
  };
}

/** Forges the default-provider pointer at an arbitrary id. */
function insertDefaultPointer(db: ReturnType<typeof openDatabase>, masterKey: Buffer, providerId: string | null): void {
  const encrypted = encryptRootAgentRecord(
    masterKey,
    "agent-provider-default",
    "agent-provider-default",
    JSON.stringify({ version: 1, defaultProviderId: providerId }),
  );
  db.prepare(`
    INSERT INTO agent_provider_configurations (provider_id, encrypted_configuration, crypto_version, created_at, updated_at)
    VALUES ('agent-provider-default', ?, 1, ?, ?)
    ON CONFLICT(provider_id) DO UPDATE SET encrypted_configuration = excluded.encrypted_configuration
  `).run(encrypted, timestamp, timestamp);
}

describe("agent provider kinds: read-lenient, write-strict", () => {
  it("roles derive from the kind map, including kinds this build cannot write", () => {
    expect(providerRolesForKind("openai-compatible")).toEqual(["chat"]);
    expect(providerRolesForKind("ollama")).toEqual(["chat"]);
    expect(providerRolesForKind("system-one")).toEqual(["decision"]);
    expect(providerRolesForKind("chatgpt-plan")).toEqual(["interactive-chat"]);
    expect(providerRolesForKind("brand-new-transport")).toEqual([]);
    // system-one became writable in P1; a genuinely unknown kind stays unsupported.
    expect(providerKindSupported("system-one")).toBe(true);
    expect(providerKindSupported("brand-new-transport")).toBe(false);
    expect(providerKindSupported("openai-compatible")).toBe(true);
  });

  it("lists and deletes an unknown-kind row without taking other rows down", async () => {
    const { db, masterKey, service } = createTestService();
    try {
      const known = service.createProvider({
        label: "Local Ollama",
        kind: "ollama",
        endpoint: "http://127.0.0.1:11434/v1",
        model: "llama3.2",
        timeoutMs: 30_000,
        allowCloudMailContent: false,
        makeDefault: true,
      });
      insertRawConfiguration(db, masterKey, rawConfiguration("provider-future", "future-decision-model"), "provider-future");

      const listed = service.providerList().items;
      expect(listed).toHaveLength(2);
      const future = listed.find((item) => item.id === "provider-future");
      expect(future).toBeDefined();
      expect(future?.kind).toBe("future-decision-model");
      expect(future?.supported).toBe(false);
      // Capability-aware: an unspeakable kind is never "configured", so no
      // call site can pick it for a chat request.
      expect(future?.configured).toBe(false);
      expect(future?.roles).toEqual([]);
      expect(future?.apiKeyConfigured).toBe(true);
      // The known row is untouched by its exotic neighbour.
      const local = listed.find((item) => item.id === known.id);
      expect(local?.supported).toBe(true);
      expect(local?.configured).toBe(true);
      expect(service.providerList().defaultProviderId).toBe(known.id);

      await expect(service.checkProvider("provider-future")).rejects.toMatchObject({
        code: "NOT_SUPPORTED",
        statusCode: 422,
      });

      service.deleteProvider("provider-future");
      expect(service.providerList().items.map((item) => item.id)).toEqual([known.id]);
    } finally {
      await service.close();
      db.close();
    }
  });

  it("quarantines a provider payload version this build does not know", async () => {
    const { db, masterKey, service } = createTestService();
    try {
      const known = service.createProvider({
        label: "Local Ollama",
        kind: "ollama",
        endpoint: "http://127.0.0.1:11434/v1",
        model: "llama3.2",
        timeoutMs: 30_000,
        allowCloudMailContent: false,
      });
      insertRawConfiguration(
        db,
        masterKey,
        { ...rawConfiguration("provider-future-version", "openai-compatible"), version: 2 },
        "provider-future-version",
      );

      const list = service.providerList();
      expect(list.items.map((item) => item.id)).toEqual([known.id]);
      expect(list.quarantined).toEqual([
        { id: "provider-future-version", reason: "unsupported_version", version: 2 },
      ]);

      service.deleteProvider("provider-future-version");
      expect(service.providerList().quarantined).toEqual([]);
    } finally {
      await service.close();
      db.close();
    }
  });

  it.each([
    { version: 2, kind: "openai-compatible" },
    { version: 1, kind: "future-chat-transport" },
  ])("preserves the saved default for unreadable model version $version, kind $kind", async ({ version, kind }) => {
    const { db, masterKey, service } = createTestService();
    try {
      const id = "provider-future";
      insertRawConfiguration(db, masterKey, { ...rawConfiguration(id, kind), version }, id);
      insertDefaultPointer(db, masterKey, id);

      expect(service.providerList().defaultProviderId).toBeNull();
      const pointerId = "agent-provider-default";
      const encrypted = db.prepare(`
        SELECT encrypted_configuration FROM agent_provider_configurations WHERE provider_id = ?
      `).pluck().get(pointerId) as string;
      const stored = JSON.parse(decryptRootAgentRecord(masterKey, pointerId, pointerId, encrypted));
      expect(stored.defaultProviderId).toBe(id);
    } finally {
      await service.close();
      db.close();
    }
  });

  it("never reports a decision-only row as the default model", async () => {
    const { db, masterKey, service } = createTestService();
    try {
      insertRawConfiguration(db, masterKey, rawConfiguration("provider-decision", "system-one"), "provider-decision");
      // A newer build pointed the default at the decision model; this build
      // must report no default rather than hand a non-chat row to chat sites.
      insertDefaultPointer(db, masterKey, "provider-decision");
      expect(service.providerList().defaultProviderId).toBeNull();

      // The next chat provider still auto-claims the vacant default slot.
      const chat = service.createProvider({
        label: "Cloud chat",
        kind: "openai-compatible",
        endpoint: "https://api.example.test/v1",
        model: "chat-model",
        timeoutMs: 30_000,
        allowCloudMailContent: true,
      });
      expect(service.providerList().defaultProviderId).toBe(chat.id);
      // …and the decision row keeps its role label for the UI badge.
      const decision = service.providerList().items.find((item) => item.id === "provider-decision");
      expect(decision?.roles).toEqual(["decision"]);
    } finally {
      await service.close();
      db.close();
    }
  });

  it("rejects makeDefault for a decision-only row but saves it without the flag", async () => {
    const { db, service } = createTestService();
    try {
      const input = {
        label: "System One",
        kind: "system-one" as const,
        endpoint: "https://api.typesafe.ai/v1",
        model: "jev-latest",
        timeoutMs: 30_000,
        allowCloudMailContent: false,
      };

      // The web form no longer offers the switch for this kind, but a stale
      // client (or a hand-written request) must still get the same 400 rather
      // than silently owning the default slot.
      expect(() => service.createProvider({ ...input, makeDefault: true })).toThrowError(
        expect.objectContaining({ code: "INVALID_ARGUMENT", statusCode: 400 }),
      );
      expect(service.providerList().items).toHaveLength(0);

      const saved = service.createProvider({ ...input, makeDefault: false });
      expect(saved.roles).toEqual(["decision"]);
      expect(service.providerList().defaultProviderId).toBeNull();
    } finally {
      await service.close();
      db.close();
    }
  });
});

it("binds manual chat to the selected ChatGPT account without exposing it as a default or background model", async () => {
  const db = openDatabase(":memory:");
  const masterKey = randomBytes(32);
  applyAgentStoreSchema(db, timestamp);
  db.prepare(`
    INSERT INTO accounts (id, email, provider, provider_name, encrypted_password,
      imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure, username_mode, status, created_at)
    VALUES ('account-1', 'inbox@example.test', 'custom', 'Fixture', 'encrypted',
      'imap.example.test', 993, 1, 'smtp.example.test', 465, 1, 'email', 'connected', ?)
  `).run(timestamp);
  const lifecycle = new AccountLifecycleStore(db, masterKey);
  const clock = () => new Date(timestamp);
  const credentials = new ChatGptPlanCredentialStore(db, masterKey, clock);
  const noNetwork = async (): Promise<never> => { throw new Error("Unexpected OAuth network call"); };
  const oauth = new ChatGptPlanOAuthService(credentials, { exchangeCode: noNetwork, refresh: noNetwork, revoke: noNetwork }, clock);
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response([
    'data: {"type":"response.output_text.delta","delta":"Hello"}\n\n',
    'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
  ].join(""), { headers: { "content-type": "text/event-stream" } }));
  const service = new AgentService({
    db, masterKey, lifecycle, sourceEvents: new AgentSourceEventOutbox(db, masterKey, lifecycle),
    chatGptPlanOAuth: oauth, chatGptPlanFetch: fetchImpl,
  });
  const seed = (subject: string, accessToken: string) => credentials.create({
    email: `${subject}@example.test`, subject, issuer: SIWC_ISSUER, clientId: "client", hostId: "host",
    scopes: [...SIWC_SCOPES], accessToken, refreshToken: "synthetic-refresh", idToken: null, tokenType: "Bearer",
    expiresAt: new Date(clock().getTime() + 3_600_000).toISOString(), earliestRefreshAt: null,
  });
  try {
    seed("first", "unselected-fixture");
    const selected = seed("second", "selected-fixture");
    const config = {
      label: "Signed-in preview", kind: "chatgpt-plan" as const, endpoint: SIWC_RESOURCE,
      model: "signed-in-model", timeoutMs: 30_000, allowCloudMailContent: true, credentialId: selected.id,
    };
    const provider = service.createProvider(config);
    expect(provider).toMatchObject({ credentialId: selected.id, configured: true, apiKeyConfigured: false, roles: ["interactive-chat"] });
    expect(service.providerList().defaultProviderId).toBeNull();
    expect(() => service.updateProvider(provider.id, { ...config, makeDefault: true })).toThrow(/默认模型/);
    expect(() => service.createProvider({ ...config, credentialId: "missing-credential" })).toThrow(/不存在/);
    expect(() => service.updateProvider(provider.id, { ...config, endpoint: "https://other.example.test/v1" })).toThrow(/固定服务地址/);
    expect(() => service.updateProvider(provider.id, { ...config, apiKey: "ordinary-key" })).toThrow(/已连接账户/);

    const send = async (mode: "agent" | "chat") => {
      const conversation = service.createConversation({
        providerId: provider.id,
        title: "Preview",
        scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
      });
      for await (const _event of service.streamMessage(conversation.id, {
        content: "Hello", providerId: provider.id, mode, scope: conversation.scope,
      })) {
        // Drain the stream to persist the assistant turn.
      }
      return service.getConversation(conversation.id).messages.at(-1);
    };
    expect(await send("agent")).toMatchObject({ state: "error", error: { code: "PERMISSION_DENIED" } });
    credentials.setBackgroundConsent(selected.id, true);
    await expect(service.translateWithProvider(provider.id, "Fixture", "en-US")).rejects.toThrow(/manual chat only/);
    expect(fetchImpl).not.toHaveBeenCalled();

    expect(await send("chat")).toMatchObject({ state: "complete", content: "Hello" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(`${SIWC_RESOURCE}/responses`);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer selected-fixture");
    expect(JSON.stringify(service.providerList())).not.toContain("selected-fixture");

    credentials.delete(selected.id);
    expect(service.providerList().items.find((item) => item.id === provider.id)?.configured).toBe(false);
    expect(await send("chat")).toMatchObject({ state: "error", error: { code: "PROVIDER_AUTH_FAILED" } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  } finally {
    await service.close();
    masterKey.fill(0);
    db.close();
  }
});
