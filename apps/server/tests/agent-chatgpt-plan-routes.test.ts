import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db.js";
import { applyAgentStoreSchema } from "../src/agent/schema.js";
import { ChatGptPlanCredentialStore } from "../src/agent/siwc/credential-store.js";
import {
  ChatGptPlanOAuthService,
  SIWC_REQUIRED_SCOPE,
  type SiwcOAuthTransport,
} from "../src/agent/siwc/oauth.js";
import { registerChatGptPlanRoutes } from "../src/routes/chatgpt-plan.js";
import { updateAppSettings } from "../src/settings.js";
import type { RuntimeContext } from "../src/types.js";

const NOW = new Date("2026-12-01T10:00:00.000Z");

function fakeTransport(): SiwcOAuthTransport {
  return {
    exchangeCode: async () => ({
      accessToken: "access",
      refreshToken: "refresh",
      idToken: "id",
      tokenType: "Bearer",
      expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
      earliestRefreshAt: null,
      scopes: ["openid", SIWC_REQUIRED_SCOPE],
      subject: "subject-1",
      email: "user@example.com",
      issuer: "https://auth.openai.com",
    }),
    refresh: async () => ({
      accessToken: "access-2",
      refreshToken: "refresh-2",
      idToken: "id-2",
      tokenType: "Bearer",
      expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
      earliestRefreshAt: null,
      scopes: ["openid", SIWC_REQUIRED_SCOPE],
    }),
    revoke: async () => undefined,
  };
}

function createApp(transport: SiwcOAuthTransport = fakeTransport()) {
  const db = openDatabase(":memory:");
  const masterKey = randomBytes(32);
  applyAgentStoreSchema(db, NOW.toISOString());
  const service = new ChatGptPlanOAuthService(
    new ChatGptPlanCredentialStore(db, masterKey, () => NOW),
    transport,
    () => NOW,
  );
  const app = Fastify({ logger: false });
  registerChatGptPlanRoutes(app, {
    context: { db, masterKey } as RuntimeContext,
    service,
    publicBaseUrl: "http://127.0.0.1:3210",
  });
  return { app, service, db };
}

describe("ChatGPT plan routes", () => {
  const apps: Array<ReturnType<typeof createApp>["app"]> = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("starts a connection, receives the callback, toggles consent and disconnects", async () => {
    const { app } = createApp();
    apps.push(app);

    const empty = await app.inject({ method: "GET", url: "/api/agent/chatgpt-plan/credentials" });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ ok: true, items: [], quarantined: [] });

    const started = await app.inject({ method: "POST", url: "/api/agent/chatgpt-plan/connect/start", payload: {} });
    expect(started.statusCode).toBe(200);
    const startBody = started.json() as { ok: boolean; attemptId: string; authorizationUrl: string };
    expect(startBody.ok).toBe(true);
    const authorizationUrl = new URL(startBody.authorizationUrl);
    const state = authorizationUrl.searchParams.get("state")!;

    const pending = await app.inject({ method: "GET", url: `/api/agent/chatgpt-plan/attempts/${startBody.attemptId}` });
    expect(pending.json()).toMatchObject({ ok: true, attempt: { status: "pending" } });

    const callback = await app.inject({
      method: "GET",
      url: `/auth/callback?state=${encodeURIComponent(state)}&code=code-1&client_id=oaiapp_issued`,
    });
    expect(callback.statusCode).toBe(200);
    expect(callback.body).toContain('lang="zh-CN"');
    expect(callback.body).toContain("Nami Mail 授权完成");
    expect(callback.body).toContain("<dd>user@example.com</dd>");

    const listed = await app.inject({ method: "GET", url: "/api/agent/chatgpt-plan/credentials" });
    const items = (listed.json() as { items: Array<{ id: string; email: string; backgroundAutoReplyConsentAt: string | null }> }).items;
    expect(items).toHaveLength(1);
    expect(items[0]!.email).toBe("user@example.com");
    expect(items[0]!.backgroundAutoReplyConsentAt).toBeNull();

    const consent = await app.inject({
      method: "PATCH",
      url: `/api/agent/chatgpt-plan/credentials/${items[0]!.id}/consent`,
      payload: { enabled: true },
    });
    expect(consent.statusCode).toBe(200);
    expect((consent.json() as { item: { backgroundAutoReplyConsentAt: string | null } }).item.backgroundAutoReplyConsentAt).toBe(NOW.toISOString());

    const disconnect = await app.inject({
      method: "POST",
      url: `/api/agent/chatgpt-plan/credentials/${items[0]!.id}/disconnect`,
    });
    expect(disconnect.json()).toEqual({ ok: true, revokedRemote: true });
    expect((await app.inject({ method: "GET", url: "/api/agent/chatgpt-plan/credentials" })).json()).toEqual({ ok: true, items: [], quarantined: [] });
  });

  it("returns a full HTML error page for an invalid callback", async () => {
    const { app, db } = createApp();
    apps.push(app);
    updateAppSettings(db, { locale: "en-US", theme: "dark" });
    const response = await app.inject({ method: "GET", url: "/auth/callback?state=unknown&code=code" });
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain('lang="en-US" data-theme="dark"');
    expect(response.body).toContain("Nami Mail authorization not completed");
    expect(response.body).toContain('role="alert"');
    expect(response.body).not.toContain("window.close()");
  });

  it("renders an OAuth error description as text in the callback page", async () => {
    const { app, service } = createApp();
    apps.push(app);
    const started = service.start({ redirectUri: "http://127.0.0.1:3210/auth/callback" });
    const state = new URL(started.authorizationUrl).searchParams.get("state");
    const query = new URLSearchParams({ state: state!, error: "access_denied", error_description: "Account <unavailable> & permissions missing" });
    const response = await app.inject({ method: "GET", url: `/auth/callback?${query}` });
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain("Account &lt;unavailable&gt; &amp; permissions missing");
  });

  it("returns a conflict for a disconnect superseded by an explicit reconnect callback", async () => {
    let startRevoke!: () => void;
    let finishRevoke!: () => void;
    const revokeStarted = new Promise<void>((resolve) => { startRevoke = resolve; });
    const pendingRevoke = new Promise<void>((resolve) => { finishRevoke = resolve; });
    const { app, service } = createApp({
      ...fakeTransport(),
      revoke: () => { startRevoke(); return pendingRevoke; },
    });
    apps.push(app);
    const redirectUri = "http://127.0.0.1:3210/auth/callback";
    const started = service.start({ redirectUri });
    const state = new URL(started.authorizationUrl).searchParams.get("state");
    const { credentialId } = await service.complete(`${redirectUri}?state=${state}&code=first&client_id=oaiapp_issued`);

    const disconnect = app.inject({ method: "POST", url: `/api/agent/chatgpt-plan/credentials/${credentialId}/disconnect` });
    await revokeStarted;
    const reconnect = service.start({ redirectUri, credentialId });
    const reconnectState = new URL(reconnect.authorizationUrl).searchParams.get("state");
    const callback = await app.inject({ method: "GET", url: `/auth/callback?state=${reconnectState}&code=reconnect` });
    finishRevoke();

    expect(callback.statusCode).toBe(200);
    const response = await disconnect;
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ ok: false, code: "conflict", reason: "credential_changed" });
    expect(service.list()).toEqual([expect.objectContaining({ id: credentialId, status: "ready", lastError: null })]);
  });

  it("lists and deletes unreadable credentials while refusing healthy ones", async () => {
    const { app, db } = createApp();
    apps.push(app);

    const started = await app.inject({ method: "POST", url: "/api/agent/chatgpt-plan/connect/start", payload: {} });
    const state = new URL((started.json() as { authorizationUrl: string }).authorizationUrl).searchParams.get("state")!;
    await app.inject({ method: "GET", url: `/auth/callback?state=${encodeURIComponent(state)}&code=code-1&client_id=oaiapp_issued` });
    const healthy = (await app.inject({ method: "GET", url: "/api/agent/chatgpt-plan/credentials" })).json() as { items: Array<{ id: string }> };

    db.prepare(`
      INSERT INTO agent_provider_credentials (
        credential_id, provider_kind, encrypted_payload, crypto_version, created_at, updated_at
      ) VALUES ('quarantined-row', 'openai-chatgpt-plan', 'not-decryptable', 2, ?, ?)
    `).run(NOW.toISOString(), NOW.toISOString());

    const listed = (await app.inject({ method: "GET", url: "/api/agent/chatgpt-plan/credentials" })).json() as {
      items: Array<{ id: string }>;
      quarantined: Array<{ id: string; reason: string }>;
    };
    expect(listed.items.map((item) => item.id)).toEqual([healthy.items[0]!.id]);
    expect(listed.quarantined).toEqual([{ id: "quarantined-row", reason: "unsupported_crypto_version", version: null }]);

    const refused = await app.inject({ method: "DELETE", url: `/api/agent/chatgpt-plan/credentials/${healthy.items[0]!.id}` });
    expect(refused.statusCode).toBe(400);

    const deleted = await app.inject({ method: "DELETE", url: "/api/agent/chatgpt-plan/credentials/quarantined-row" });
    expect(deleted.json()).toEqual({ ok: true });
    const after = (await app.inject({ method: "GET", url: "/api/agent/chatgpt-plan/credentials" })).json() as { quarantined: unknown[] };
    expect(after.quarantined).toEqual([]);
  });
});
