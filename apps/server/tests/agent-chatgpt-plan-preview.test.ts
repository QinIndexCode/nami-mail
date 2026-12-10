import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { AgentService } from "../src/agent-service.js";
import { AccountLifecycleStore } from "../src/agent/lifecycle.js";
import { applyAgentStoreSchema } from "../src/agent/schema.js";
import { ChatGptPlanCredentialStore } from "../src/agent/siwc/credential-store.js";
import { ChatGptPlanOAuthService, SIWC_REQUIRED_SCOPE, type SiwcOAuthTransport } from "../src/agent/siwc/oauth.js";
import { AgentSourceEventOutbox } from "../src/agent/source-events.js";
import { buildApp } from "../src/app.js";
import { openDatabase } from "../src/db.js";

it("connects, binds, chats, refreshes and disconnects through the local preview routes", async () => {
  const db = openDatabase(":memory:");
  const masterKey = randomBytes(32);
  let currentTime = new Date("2026-12-05T00:00:00.000Z");
  const now = () => currentTime;
  const tokens = (generation: number) => ({
    accessToken: `fixture-access-${generation}`,
    refreshToken: `fixture-refresh-${generation}`,
    idToken: "fixture-id",
    tokenType: "Bearer",
    expiresAt: new Date(currentTime.getTime() + 3_600_000).toISOString(),
    earliestRefreshAt: null,
    scopes: ["openid", SIWC_REQUIRED_SCOPE],
  });
  const transport = {
    exchangeCode: vi.fn(async () => ({
      ...tokens(1), subject: "fixture-subject", email: "fixture@example.test", issuer: "https://auth.openai.com",
    })),
    refresh: vi.fn(async () => tokens(2)),
    revoke: vi.fn(async () => undefined),
  } satisfies SiwcOAuthTransport;
  const fetchFixture = vi.fn<typeof fetch>(async (url, options) => {
    if (String(url) === "https://api.openai.com/v1/models") {
      return Response.json({ models: [{ slug: "fixture-model", display_name: "Fixture model", visibility: "list" }] });
    }
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    expect(JSON.parse(String(options?.body))).toMatchObject({ model: "fixture-model", stream: true, store: false });
    const events = [
      { type: "response.output_text.delta", delta: "Fixture answer" },
      { type: "response.completed", response: { status: "completed" } },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  vi.stubGlobal("fetch", fetchFixture);

  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    db.prepare(`INSERT INTO accounts (
      id, email, provider, provider_name, encrypted_password, imap_host, imap_port,
      imap_secure, smtp_host, smtp_port, smtp_secure, username_mode, status, created_at
    ) VALUES ('account-1', 'mail@example.test', 'custom', 'Fixture', 'unused', 'imap.example.test',
      993, 1, 'smtp.example.test', 465, 1, 'email', 'connected', ?)`).run(now().toISOString());
    applyAgentStoreSchema(db, now().toISOString());
    const startApp = async () => {
      const lifecycle = new AccountLifecycleStore(db, masterKey);
      const oauth = new ChatGptPlanOAuthService(new ChatGptPlanCredentialStore(db, masterKey, now), transport, now);
      const agentService = new AgentService({
        db, masterKey, lifecycle, sourceEvents: new AgentSourceEventOutbox(db, masterKey, lifecycle),
        chatGptPlanOAuth: oauth, chatGptPlanFetch: fetchFixture,
      });
      const server = await buildApp({ db, masterKey, agentService });
      await server.listen({ host: "127.0.0.1", port: 0 });
      return server;
    };
    app = await startApp();
    const local = (options: { method: "GET" | "POST"; url: string; payload?: Record<string, unknown> }) => app!.inject({
      ...options,
      headers: { host: "127.0.0.1:80" },
    });
    const started = await local({ method: "POST", url: "/api/agent/chatgpt-plan/connect/start", payload: {} });
    expect(started.statusCode).toBe(200);
    const state = new URL(started.json<{ authorizationUrl: string }>().authorizationUrl).searchParams.get("state")!;
    const callback = await local({
      method: "GET", url: `/auth/callback?state=${encodeURIComponent(state)}&code=fixture-code&client_id=oaiapp_fixture`,
    });
    expect(callback.statusCode).toBe(200);
    expect(transport.exchangeCode).toHaveBeenCalledWith(expect.objectContaining({ clientId: "oaiapp_fixture" }));
    const listed = await local({ method: "GET", url: "/api/agent/chatgpt-plan/credentials" });
    const [credential] = listed.json<{ items: Array<{ id: string }> }>().items;
    expect(listed.body).not.toContain("fixture-access");
    const modelsUrl = `/api/agent/chatgpt-plan/credentials/${credential!.id}/models`;
    const models = await local({ method: "GET", url: modelsUrl });
    expect(models.json()).toMatchObject({ ok: true, items: [{ slug: "fixture-model", displayName: "Fixture model" }] });

    const bound = await local({
      method: "POST", url: "/api/agent/providers",
      payload: {
        kind: "chatgpt-plan", credentialId: credential!.id, label: "Fixture model",
        endpoint: "https://api.openai.com/v1", model: "fixture-model", timeoutMs: 60_000, allowCloudMailContent: false,
      },
    });
    expect(bound.statusCode).toBe(201);
    expect(bound.body).not.toContain("fixture-access");
    const providerId = bound.json<{ id: string }>().id;
    const scope = { mode: "selected_account", accountIds: ["account-1"], messageIds: [] };
    const conversation = await local({ method: "POST", url: "/api/agent/conversations", payload: { providerId, scope } });
    expect(conversation.statusCode).toBe(201);
    const chat = (content: string) => local({
      method: "POST", url: `/api/agent/conversations/${conversation.json<{ id: string }>().id}/messages`,
      payload: { content, mode: "chat", providerId, scope },
    });
    expect((await chat("First message")).body).toContain("Fixture answer");
    expect(transport.refresh).not.toHaveBeenCalled();
    currentTime = new Date(currentTime.getTime() + 3_600_000);
    await app.close();
    app = await startApp();
    expect((await chat("Second message")).body).toContain("Fixture answer");
    expect(transport.refresh).toHaveBeenCalledTimes(1);
    expect(fetchFixture.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))).toEqual([
      "Bearer fixture-access-1", "Bearer fixture-access-1", "Bearer fixture-access-2",
    ]);

    const disconnected = await local({ method: "POST", url: `/api/agent/chatgpt-plan/credentials/${credential!.id}/disconnect` });
    expect(disconnected.json()).toEqual({ ok: true, revokedRemote: true });
    expect(transport.revoke).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: "fixture-refresh-2" }));
    expect((await local({ method: "GET", url: modelsUrl })).statusCode).toBe(404);
    expect((await chat("After disconnect")).body).toContain('"type":"error"');
    expect(fetchFixture).toHaveBeenCalledTimes(3);
  } finally {
    await app?.close();
    db.close();
    masterKey.fill(0);
    vi.unstubAllGlobals();
  }
});
