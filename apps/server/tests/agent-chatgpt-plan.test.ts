import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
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
  createOAuth4WebApiTransport,
  SIWC_DYNAMIC_CLIENT_ID,
  SIWC_ISSUER,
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
    await service.complete(`http://127.0.0.1:3210/auth/callback?state=${state}&code=code-1&client_id=oaiapp_issued`);
    await expect(service.complete(`http://127.0.0.1:3210/auth/callback?state=${state}&code=code-2`))
      .rejects.toMatchObject({ code: "invalid_state" });
  });

  it.each(["", `&client_id=${SIWC_DYNAMIC_CLIENT_ID}`])("requires an issued client ID for the first exchange (%s)", async (query) => {
    const { store } = createStore();
    const transport = fakeTransport();
    const service = new ChatGptPlanOAuthService(store, transport, () => NOW);
    const callback = "http://127.0.0.1:3210/auth/callback";
    const attempt = service.start({ redirectUri: callback });
    const state = new URL(attempt.authorizationUrl).searchParams.get("state");
    await expect(service.complete(`${callback}?state=${state}&code=code-1${query}`))
      .rejects.toMatchObject({ code: "identity_invalid" });
    expect(transport.exchangeCode).not.toHaveBeenCalled();
  });

  it("refuses an account that did not grant plan usage", async () => {
    const { store } = createStore();
    const service = new ChatGptPlanOAuthService(store, fakeTransport({
      exchangeCode: vi.fn(async () => exchangeResult({ scopes: ["openid", "offline_access"] })),
    }), () => NOW);
    const started = service.start({ redirectUri: "http://127.0.0.1:3210/auth/callback" });
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    await expect(service.complete(`http://127.0.0.1:3210/auth/callback?state=${state}&code=code-1&client_id=oaiapp_issued`))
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
    const completed = await service.complete(`http://127.0.0.1:3210/auth/callback?state=${state}&code=code-1&client_id=oaiapp_issued`);

    const refreshed = await service.refresh(completed.credentialId);
    expect(refreshed.status).toBe("ready");
    expect(transport.refresh).toHaveBeenCalledWith(expect.objectContaining({ clientId: "oaiapp_issued" }));

    await expect(service.disconnect(completed.credentialId)).resolves.toEqual({ revokedRemote: true });
    expect(transport.revoke).toHaveBeenCalled();
    expect(service.list()).toEqual([]);
  });
});

describe("ChatGptPlanOAuthService lifecycle", () => {
  function createService(overrides: Partial<SiwcOAuthTransport> = {}) {
    const { store } = createStore();
    const transport = fakeTransport(overrides);
    const service = new ChatGptPlanOAuthService(store, transport, () => NOW);
    return { store, transport, service };
  }

  function createCredential(store: ChatGptPlanCredentialStore, overrides: { clientId?: string; expiresAt?: string; earliestRefreshAt?: string | null } = {}) {
    return store.create({
      email: "user@example.com",
      subject: "user-subject",
      issuer: "https://auth.openai.com",
      clientId: overrides.clientId ?? "oaiapp_issued",
      hostId: "urn:uuid:host",
      scopes: ["openid", SIWC_REQUIRED_SCOPE],
      accessToken: "old-access",
      refreshToken: "old-refresh",
      idToken: "old-id",
      tokenType: "Bearer",
      expiresAt: overrides.expiresAt ?? new Date(NOW.getTime() + 60 * 60_000).toISOString(),
      earliestRefreshAt: overrides.earliestRefreshAt ?? null,
    });
  }

  it("checks background consent before renewing or returning an access token", async () => {
    const { store, service, transport } = createService();
    const { id } = createCredential(store, { expiresAt: NOW_ISO });
    await expect(service.accessTokenForRequest(id, "background")).rejects.toMatchObject({ code: "background_consent_required" });
    expect(transport.refresh).not.toHaveBeenCalled();
    await expect(service.accessTokenForRequest(id, "interactive")).resolves.toBe("access-token");
    expect(transport.refresh).toHaveBeenCalledTimes(1);
  });

  it("repairs a legacy dynamic client binding during an explicit reconnect", async () => {
    const { store, service } = createService({ exchangeCode: async () => exchangeResult({ refreshToken: null }) });
    const { id } = createCredential(store, { clientId: SIWC_DYNAMIC_CLIENT_ID });
    await expect(service.accessTokenForRequest(id, "interactive")).rejects.toMatchObject({ code: "reauth_required" });
    const callback = "http://127.0.0.1:3210/auth/callback";
    const reconnect = service.start({ redirectUri: callback, credentialId: id });
    const url = new URL(reconnect.authorizationUrl);
    expect(url.searchParams.get("client_id")).toBe(SIWC_DYNAMIC_CLIENT_ID);
    expect(url.searchParams.get("id_token_hint")).toBeNull();
    const state = url.searchParams.get("state");
    await expect(service.complete(`${callback}?state=${state}&code=code-2&client_id=oaiapp_issued`))
      .resolves.toMatchObject({ credentialId: id });
    expect(store.get(id)).toMatchObject({ clientId: "oaiapp_issued", refreshToken: null });
  });

  it("discards a refresh result that arrives after reauthorization", async () => {
    let finishRefresh!: (value: ReturnType<typeof tokenResult>) => void;
    const refresh = new Promise<ReturnType<typeof tokenResult>>((resolve) => { finishRefresh = resolve; });
    const { store, service } = createService({
      refresh: () => refresh,
      exchangeCode: async () => exchangeResult({ accessToken: "reconnected-access", refreshToken: "reconnected-refresh" }),
    });
    const { id } = createCredential(store);
    const superseded = expect(service.refresh(id)).rejects.toMatchObject({ code: "credential_changed" });
    const callback = "http://127.0.0.1:3210/auth/callback";
    const reconnect = service.start({ redirectUri: callback, credentialId: id });
    const state = new URL(reconnect.authorizationUrl).searchParams.get("state");
    await service.complete(`${callback}?state=${state}&code=code-2`);
    finishRefresh(tokenResult({ accessToken: "stale-access", refreshToken: "stale-refresh" }));
    await superseded;
    await expect(service.accessTokenForRequest(id, "interactive")).resolves.toBe("reconnected-access");
    expect(store.get(id)?.refreshToken).toBe("reconnected-refresh");
  });

  it("keeps stored refresh and id tokens when the token endpoint omits them", async () => {
    const { store, service } = createService({
      refresh: vi.fn(async () => tokenResult({ refreshToken: null, idToken: null, scopes: [] })),
    });
    const created = createCredential(store);

    await service.refresh(created.id);

    const stored = store.get(created.id)!;
    expect(stored.refreshToken).toBe("old-refresh");
    expect(stored.idToken).toBe("old-id");
    expect(stored.scopes).toEqual(["openid", SIWC_REQUIRED_SCOPE]);
  });

  it("shares one refresh request between concurrent callers", async () => {
    let release!: () => void;
    const refresh = vi.fn(() => new Promise<ReturnType<typeof tokenResult>>((resolve) => {
      release = () => resolve(tokenResult());
    }));
    const { store, service } = createService({ refresh });
    const created = createCredential(store);

    const first = service.refresh(created.id);
    const second = service.refresh(created.id);
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);
    release();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps tokens usable after a transient refresh failure", async () => {
    const { store, service } = createService({
      refresh: vi.fn(async () => { throw new TypeError("fetch failed"); }),
    });
    const created = createCredential(store);

    await expect(service.refresh(created.id)).rejects.toMatchObject({ code: "refresh_failed", retryable: true });

    const stored = store.get(created.id)!;
    expect(stored.accessToken).toBe("old-access");
    expect(stored.refreshToken).toBe("old-refresh");
    expect(stored.status).toBe("ready");
    expect(stored.lastError).toMatchObject({ code: "refresh_failed" });
    expect(stored.earliestRefreshAt).toBeNull();
  });

  it("requires reauthorization when the token endpoint rejects the grant", async () => {
    const { store, service } = createService({
      refresh: vi.fn(async () => {
        throw Object.assign(new Error("invalid_grant"), { error: "invalid_grant", status: 400 });
      }),
    });
    const created = createCredential(store);

    await expect(service.refresh(created.id)).rejects.toMatchObject({ code: "reauth_required", retryable: false });

    const stored = store.get(created.id)!;
    expect(stored.status).toBe("reauth_required");
    expect(stored.accessToken).toBe("");
    expect(stored.refreshToken).toBeNull();
  });

  it("schedules refresh at earliestRefreshAt rather than at expiry alone", async () => {
    let current = NOW;
    const { store } = createStore();
    const refresh = vi.fn(async () => tokenResult());
    const service = new ChatGptPlanOAuthService(store, fakeTransport({ refresh }), () => current);
    const created = createCredential(store, {
      expiresAt: new Date(NOW.getTime() + 10 * 60_000).toISOString(),
      earliestRefreshAt: new Date(NOW.getTime() + 30 * 60_000).toISOString(),
    });

    await expect(service.refreshIfDue(created.id)).resolves.toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();

    current = new Date(NOW.getTime() + 31 * 60_000);
    await expect(service.refreshIfDue(created.id)).resolves.toMatchObject({ id: created.id });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("rejects reconnecting to a different ChatGPT account", async () => {
    const exchangeCode = vi.fn(async () => exchangeResult());
    const { store, service } = createService({ exchangeCode });
    const started = service.start({ redirectUri: "http://127.0.0.1:3210/auth/callback" });
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    const completed = await service.complete(`http://127.0.0.1:3210/auth/callback?state=${state}&code=code-1&client_id=oaiapp_issued`);

    const reconnect = service.start({ redirectUri: "http://127.0.0.1:3210/auth/callback", credentialId: completed.credentialId });
    const reconnectState = new URL(reconnect.authorizationUrl).searchParams.get("state")!;
    exchangeCode.mockResolvedValueOnce(exchangeResult({ subject: "other-subject" }));
    await expect(service.complete(`http://127.0.0.1:3210/auth/callback?state=${reconnectState}&code=code-2`))
      .rejects.toMatchObject({ code: "identity_mismatch" });

    expect(service.getAttempt(reconnect.attemptId)).toMatchObject({ status: "failed", code: "identity_mismatch" });
    expect(store.get(completed.credentialId)?.subject).toBe("user-subject");
    expect(service.list()).toHaveLength(1);
  });

  it("deduplicates a fresh sign-in for the same issuer, subject and client", async () => {
    const { service } = createService();
    const first = service.start({ redirectUri: "http://127.0.0.1:3210/auth/callback" });
    const firstState = new URL(first.authorizationUrl).searchParams.get("state")!;
    const one = await service.complete(`http://127.0.0.1:3210/auth/callback?state=${firstState}&code=code-1&client_id=oaiapp_issued`);

    const second = service.start({ redirectUri: "http://127.0.0.1:3210/auth/callback" });
    const secondState = new URL(second.authorizationUrl).searchParams.get("state")!;
    const two = await service.complete(`http://127.0.0.1:3210/auth/callback?state=${secondState}&code=code-2&client_id=oaiapp_issued`);

    expect(two.credentialId).toBe(one.credentialId);
    expect(service.list()).toHaveLength(1);
  });

  it("keeps the local row disabled when remote revocation fails, then retries", async () => {
    const revoke = vi.fn()
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(undefined);
    const { store, service } = createService({ revoke });
    const created = createCredential(store);

    const failed = await service.disconnect(created.id);
    expect(failed).toMatchObject({
      revokedRemote: false,
      item: { id: created.id, status: "disconnecting", lastError: { code: "revoke_failed" } },
    });
    const retained = store.get(created.id)!;
    expect(retained.refreshToken).toBe("old-refresh");
    expect(retained.disconnectRequestedAt).toBe(NOW_ISO);

    await expect(service.disconnect(created.id)).resolves.toEqual({ revokedRemote: true });
    expect(store.get(created.id)).toBeUndefined();
  });

  it("stays disconnected locally and revokes the rotated token when refresh completes late", async () => {
    let finishRefresh!: (tokens: ReturnType<typeof tokenResult>) => void;
    const pendingRefresh = new Promise<ReturnType<typeof tokenResult>>((resolve) => {
      finishRefresh = resolve;
    });
    const revoke = vi.fn()
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(undefined);
    const { store, service } = createService({ refresh: () => pendingRefresh, revoke });
    const { id } = createCredential(store);

    const refreshing = service.refresh(id);
    const disconnecting = service.disconnect(id);
    expect(store.get(id)?.status).toBe("disconnecting");
    expect(revoke).not.toHaveBeenCalled();

    finishRefresh(tokenResult({ refreshToken: "rotated-refresh" }));
    await expect(refreshing).resolves.toMatchObject({ status: "disconnecting" });
    await expect(disconnecting).resolves.toMatchObject({
      revokedRemote: false,
      item: { id, status: "disconnecting", lastError: { code: "revoke_failed" } },
    });
    expect(revoke).toHaveBeenLastCalledWith({ clientId: "oaiapp_issued", refreshToken: "rotated-refresh" });
    await expect(service.disconnect(id)).resolves.toEqual({ revokedRemote: true });
    expect(store.get(id)).toBeUndefined();
  });

  it.each(["succeeds", "fails"])("preserves an explicit reconnect when the old revoke later %s", async (outcome) => {
    let finishRevoke!: () => void;
    const revoke = vi.fn(() => new Promise<void>((resolve, reject) => {
      finishRevoke = () => {
        if (outcome === "succeeds") resolve();
        else reject(new TypeError("network down"));
      };
    }));
    const { store, service } = createService({
      exchangeCode: async () => exchangeResult({ accessToken: "reconnected-access", refreshToken: "reconnected-refresh" }),
      revoke,
    });
    const { id } = createCredential(store);
    const disconnecting = service.disconnect(id);
    const redirectUri = "http://127.0.0.1:3210/auth/callback";
    const reconnect = service.start({ redirectUri, credentialId: id });
    const state = new URL(reconnect.authorizationUrl).searchParams.get("state");

    await expect(service.complete(`${redirectUri}?state=${state}&code=code-2`)).resolves.toMatchObject({ credentialId: id });
    const superseded = expect(disconnecting).rejects.toMatchObject({ code: "credential_changed" });
    finishRevoke();
    await superseded;
    expect(revoke).toHaveBeenCalledWith({ clientId: "oaiapp_issued", refreshToken: "old-refresh" });
    expect(store.get(id)).toMatchObject({ status: "ready", refreshToken: "reconnected-refresh", lastError: null });
  });

  it("shares one in-flight revoke for concurrent disconnects and deletes the old credential", async () => {
    let finishRevoke!: () => void;
    const pendingRevoke = new Promise<void>((resolve) => { finishRevoke = resolve; });
    const revoke = vi.fn(() => pendingRevoke);
    const { store, service } = createService({ revoke });
    const { id } = createCredential(store);

    const first = service.disconnect(id);
    const second = service.disconnect(id);
    expect(store.get(id)?.status).toBe("disconnecting");
    finishRevoke();
    await expect(Promise.all([first, second])).resolves.toEqual([{ revokedRemote: true }, { revokedRemote: true }]);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(store.get(id)).toBeUndefined();
  });
});

describe("createOAuth4WebApiTransport", () => {
  // Exercise the production OAuth library against an entirely local issuer
  // fixture. A mocked exchangeCode would skip signature checks altogether.
  function signedSession() {
    const { db, store } = createStore();
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = { ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256", use: "sig" };
    const clientId = "oaiapp_signed_fixture";
    const redirectUri = "http://127.0.0.1:3210/auth/callback";
    const tokenUrl = `${SIWC_ISSUER}/api/accounts/oauth/token`;
    const jwksUrl = `${SIWC_ISSUER}/.well-known/jwks.json`;
    let idToken: string;
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      if (String(url) === `${SIWC_ISSUER}/.well-known/openid-configuration`) {
        return Response.json({ issuer: SIWC_ISSUER, token_endpoint: tokenUrl, jwks_uri: jwksUrl });
      }
      if (String(url) === jwksUrl) return Response.json({ keys: [key] });
      if (String(url) !== tokenUrl) throw new Error("Unexpected OAuth request");
      return Response.json({
        token_type: "Bearer", id_token: idToken, access_token: "local-access", refresh_token: "local-refresh",
        scope: `openid offline_access resource.invoke ${SIWC_REQUIRED_SCOPE}`, expires_in: 3600,
      });
    });
    const service = new ChatGptPlanOAuthService(store, createOAuth4WebApiTransport({ fetchImpl }));
    const started = service.start({ redirectUri });
    const params = new URL(started.authorizationUrl).searchParams;
    const callback = `${redirectUri}?code=fixture&client_id=${clientId}&state=${params.get("state")}`;
    const issue = (subject: string, invalid = false) => {
      const timestamp = Math.floor(Date.now() / 1000);
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const body = [
        encode({ alg: key.alg, kid: key.kid }),
        encode({ iss: SIWC_ISSUER, aud: clientId, sub: subject, nonce: params.get("nonce"), iat: timestamp, exp: timestamp + 300 }),
      ].join(".");
      const signature = sign("sha256", Buffer.from(body), privateKey);
      if (invalid) signature[0] = signature[0]! ^ 1;
      idToken = `${body}.${signature.toString("base64url")}`;
    };
    return { db, service, callback, issue, fetchImpl, jwksUrl };
  }

  it("rejects an invalid ID-token signature before creating a profile", async () => {
    const { db, service, callback, issue } = signedSession();
    try {
      issue("fixture-subject", true);
      await expect(service.complete(callback)).rejects.toMatchObject({ code: "token_exchange_failed" });
      expect(service.list()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("verifies the signed identity on sign-in and binds renewal to the same subject", async () => {
    const { db, service, callback, issue, fetchImpl, jwksUrl } = signedSession();
    try {
      issue("fixture-subject");
      const { credentialId } = await service.complete(callback);
      expect(fetchImpl.mock.calls.some(([url]) => String(url) === jwksUrl)).toBe(true);
      await expect(service.refresh(credentialId)).resolves.toMatchObject({ id: credentialId });
      issue("another-subject");
      await expect(service.refresh(credentialId)).rejects.toMatchObject({ code: "reauth_required" });
      await expect(service.accessTokenForRequest(credentialId, "interactive")).rejects.toMatchObject({ code: "reauth_required" });
    } finally {
      db.close();
    }
  });

  it("requests discovery once per attempt and retries after a failed discovery", async () => {
    const tokenEndpoint = `${SIWC_ISSUER}/oauth/token`;
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(Response.json({ issuer: SIWC_ISSUER, token_endpoint: tokenEndpoint }))
      .mockImplementation(async () => Response.json({ access_token: "access-token", token_type: "Bearer" }));
    const transport = createOAuth4WebApiTransport({ fetchImpl, now: () => NOW });
    const input = { clientId: SIWC_DYNAMIC_CLIENT_ID, subject: "fixture-subject", refreshToken: "test-refresh", hostId: "urn:uuid:host" };

    await expect(transport.refresh(input)).rejects.toThrow("network down");
    await expect(transport.refresh(input)).resolves.toMatchObject({ accessToken: "access-token" });
    await expect(transport.refresh(input)).resolves.toMatchObject({ accessToken: "access-token" });
    const discoveryEndpoint = `${SIWC_ISSUER}/.well-known/openid-configuration`;
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([discoveryEndpoint, discoveryEndpoint, tokenEndpoint, tokenEndpoint]);
  });
});
