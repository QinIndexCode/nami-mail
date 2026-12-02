import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db.js";
import { applyAgentStoreSchema } from "../src/agent/schema.js";
import { encryptRootAgentRecord } from "../src/agent/store-crypto.js";
import {
  CHATGPT_PLAN_PROVIDER_KIND,
  ChatGptPlanCredentialError,
  ChatGptPlanCredentialStore,
} from "../src/agent/siwc/credential-store.js";
import {
  ChatGptPlanOAuthService,
  SIWC_DYNAMIC_CLIENT_ID,
  SIWC_REQUIRED_SCOPE,
  SIWC_RESOURCE,
  type SiwcOAuthTransport,
} from "../src/agent/siwc/oauth.js";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const NOW_ISO = NOW.toISOString();

function createStore() {
  const db = openDatabase(":memory:");
  const masterKey = randomBytes(32);
  applyAgentStoreSchema(db, NOW_ISO);
  return { db, masterKey, store: new ChatGptPlanCredentialStore(db, masterKey, () => NOW) };
}

function tokenResult(overrides: Partial<Awaited<ReturnType<SiwcOAuthTransport["refresh"]>>> = {}) {
  return {
    accessToken: "access-token",
    refreshToken: "refresh-token",
    idToken: "id-token",
    tokenType: "Bearer",
    expiresAt: new Date(NOW.getTime() + 60 * 60_000).toISOString(),
    earliestRefreshAt: null,
    scopes: ["openid", "offline_access", SIWC_REQUIRED_SCOPE],
    ...overrides,
  };
}

function exchangeResult(overrides: Partial<Awaited<ReturnType<SiwcOAuthTransport["exchangeCode"]>>> = {}) {
  return {
    ...tokenResult(),
    subject: "user-subject",
    email: "user@example.com",
    issuer: "https://auth.openai.com",
    ...overrides,
  };
}

function fakeTransport(overrides: Partial<SiwcOAuthTransport> = {}): SiwcOAuthTransport {
  return {
    exchangeCode: vi.fn(async () => exchangeResult()),
    refresh: vi.fn(async () => tokenResult()),
    revoke: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("ChatGptPlanCredentialStore", () => {
  it("stores encrypted credentials and never exposes tokens in summaries", () => {
    const { db, store } = createStore();
    const created = store.create({
      email: "user@example.com",
      subject: "user-subject",
      issuer: "https://auth.openai.com",
      clientId: "oaiapp_test",
      hostId: "urn:uuid:host",
      scopes: ["openid", SIWC_REQUIRED_SCOPE],
      accessToken: "access-token",
      refreshToken: "refresh-token",
      idToken: "id-token",
      tokenType: "Bearer",
      expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
      earliestRefreshAt: null,
    });

    expect(created.providerKind).toBe(CHATGPT_PLAN_PROVIDER_KIND);
    expect(created.backgroundAutoReplyConsentAt).toBeNull();
    expect(created.status).toBe("ready");
    expect("accessToken" in created).toBe(false);
    expect("refreshToken" in created).toBe(false);

    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.email).toBe("user@example.com");
    expect("accessToken" in listed[0]!).toBe(false);

    const secret = store.get(created.id);
    expect(secret?.accessToken).toBe("access-token");
    expect(secret?.refreshToken).toBe("refresh-token");

    const row = db.prepare("SELECT encrypted_payload FROM agent_provider_credentials WHERE credential_id = ?")
      .get(created.id) as { encrypted_payload: string };
    expect(row.encrypted_payload).not.toContain("access-token");
    expect(row.encrypted_payload).not.toContain("refresh-token");
  });

  it("marks consent per credential and clears it on disable", () => {
    const { store } = createStore();
    const created = store.create({
      email: "user@example.com",
      subject: "user-subject",
      issuer: "https://auth.openai.com",
      clientId: "oaiapp_test",
      hostId: "urn:uuid:host",
      scopes: [SIWC_REQUIRED_SCOPE],
      accessToken: "access",
      refreshToken: "refresh",
      idToken: null,
      tokenType: "Bearer",
      expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
      earliestRefreshAt: null,
    });

    expect(store.setBackgroundConsent(created.id, true).backgroundAutoReplyConsentAt).toBe(NOW_ISO);
    expect(store.setBackgroundConsent(created.id, false).backgroundAutoReplyConsentAt).toBeNull();
  });

  it("keeps one stable host id per installation", () => {
    const { store } = createStore();
    const first = store.getOrCreateHostId();
    expect(first).toMatch(/^urn:uuid:/);
    expect(store.getOrCreateHostId()).toBe(first);
  });

  it("fails closed when the master key cannot authenticate a stored row", () => {
    const { db, store } = createStore();
    const created = store.create({
      email: null,
      subject: "user-subject",
      issuer: "https://auth.openai.com",
      clientId: "oaiapp_test",
      hostId: "urn:uuid:host",
      scopes: [SIWC_REQUIRED_SCOPE],
      accessToken: "access",
      refreshToken: null,
      idToken: null,
      tokenType: "Bearer",
      expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
      earliestRefreshAt: null,
    });
    const other = new ChatGptPlanCredentialStore(db, randomBytes(32), () => NOW);
    expect(other.list()).toEqual([]);
    expect(other.listQuarantined()).toEqual([{ id: created.id, reason: "unreadable", version: null }]);
    expect(() => other.get(created.id)).toThrow(ChatGptPlanCredentialError);
  });

  it("quarantines unknown payload and crypto versions instead of hiding them", () => {
    const { db, masterKey, store } = createStore();
    const healthy = store.create({
      email: "user@example.com",
      subject: "user-subject",
      issuer: "https://auth.openai.com",
      clientId: "oaiapp_test",
      hostId: "urn:uuid:host",
      scopes: [SIWC_REQUIRED_SCOPE],
      accessToken: "access",
      refreshToken: "refresh",
      idToken: null,
      tokenType: "Bearer",
      expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
      earliestRefreshAt: null,
    });
    const insert = (id: string, payload: unknown, cryptoVersion: number): void => {
      db.prepare(`
        INSERT INTO agent_provider_credentials (
          credential_id, provider_kind, encrypted_payload, crypto_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        id,
        CHATGPT_PLAN_PROVIDER_KIND,
        encryptRootAgentRecord(masterKey, "agent-chatgpt-credential", id, JSON.stringify(payload)),
        cryptoVersion,
        NOW_ISO,
        NOW_ISO,
      );
    };
    insert("future-version", { version: 2, id: "future-version" }, 1);
    insert("future-crypto", { version: 1, id: "future-crypto" }, 2);

    expect(store.list().map((item) => item.id)).toEqual([healthy.id]);
    expect(store.listQuarantined()).toEqual([
      { id: "future-crypto", reason: "unsupported_crypto_version", version: null },
      { id: "future-version", reason: "unsupported_version", version: 2 },
    ]);
    expect(() => store.get("future-version")).toThrow(ChatGptPlanCredentialError);
    expect(store.delete("future-version")).toBe(true);
    expect(store.listQuarantined().map((item) => item.id)).toEqual(["future-crypto"]);
  });
});

describe("ChatGptPlanOAuthService", () => {
  it("builds a dynamic SIWC authorization URL and stores the issued client id", async () => {
    const { store } = createStore();
    const transport = fakeTransport();
    const service = new ChatGptPlanOAuthService(store, transport, () => NOW);

    const started = service.start({
      redirectUri: "http://127.0.0.1:3210/auth/callback",
    });
    const url = new URL(started.authorizationUrl);
    expect(url.searchParams.get("client_id")).toBe(SIWC_DYNAMIC_CLIENT_ID);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("resource")).toBe(SIWC_RESOURCE);
    expect(url.searchParams.get("scope")).toContain(SIWC_REQUIRED_SCOPE);
    expect(url.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    expect(url.searchParams.get("agent_name_hint")).toBe("Nami Mail");

    const state = url.searchParams.get("state")!;
    await expect(service.complete(
      `http://127.0.0.1:3210/auth/callback?state=${encodeURIComponent(state)}&code=code-1&client_id=oaiapp_issued`,
    )).resolves.toEqual({ credentialId: expect.any(String), email: "user@example.com" });

    const item = service.list()[0]!;
    expect(item.clientId).toBe("oaiapp_issued");
    expect(item.backgroundAutoReplyConsentAt).toBeNull();
    expect(service.getAttempt(started.attemptId)).toMatchObject({ status: "completed" });
  });

  it("rejects an unknown or reused state", async () => {
    const { store } = createStore();
    const service = new ChatGptPlanOAuthService(store, fakeTransport(), () => NOW);
    const started = service.start({ redirectUri: "http://127.0.0.1:3210/auth/callback" });
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    await service.complete(`http://127.0.0.1:3210/auth/callback?state=${state}&code=code-1`);
    await expect(service.complete(`http://127.0.0.1:3210/auth/callback?state=${state}&code=code-2`))
      .rejects.toMatchObject({ code: "invalid_state" });
  });

  it("refuses an account that did not grant plan usage", async () => {
    const { store } = createStore();
    const service = new ChatGptPlanOAuthService(store, fakeTransport({
      exchangeCode: vi.fn(async () => exchangeResult({ scopes: ["openid", "offline_access"] })),
    }), () => NOW);
    const started = service.start({ redirectUri: "http://127.0.0.1:3210/auth/callback" });
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    await expect(service.complete(`http://127.0.0.1:3210/auth/callback?state=${state}&code=code-1`))
      .rejects.toMatchObject({ code: "plan_not_granted" });
    expect(service.list()).toEqual([]);
    expect(service.getAttempt(started.attemptId)).toMatchObject({ status: "failed", code: "plan_not_granted" });
  });

  it("refreshes and revokes credentials", async () => {
    const { store } = createStore();
    const transport = fakeTransport();
    const service = new ChatGptPlanOAuthService(store, transport, () => NOW);
    const started = service.start({ redirectUri: "http://127.0.0.1:3210/auth/callback" });
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    const completed = await service.complete(`http://127.0.0.1:3210/auth/callback?state=${state}&code=code-1`);

    const refreshed = await service.refresh(completed.credentialId);
    expect(refreshed.status).toBe("ready");
    expect(transport.refresh).toHaveBeenCalledWith(expect.objectContaining({ clientId: SIWC_DYNAMIC_CLIENT_ID }));

    await expect(service.disconnect(completed.credentialId)).resolves.toEqual({ revokedRemote: true });
    expect(transport.revoke).toHaveBeenCalled();
    expect(service.list()).toEqual([]);
  });
});
