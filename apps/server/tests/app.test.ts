import fs from "node:fs";
import { request as httpRequest } from "node:http";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type * as mailModule from "../src/mail.js";

// Generated per run so the fixture carries no credential literal; the value
// only has to prove that the token header flows through to the routes.
const desktopSessionToken = `desktop-session-${randomUUID()}`;
import type { FastifyInstance } from "fastify";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp, MAX_BACKGROUND_UPLOAD_BYTES } from "../src/app.js";
import { pushFlagsRemote } from "../src/flags-outbox.js";
import { AGENT_ATTACHMENT_TEXT_LIMIT, AgentService, composeAttachmentContent } from "../src/agent-service.js";
import { AccountLifecycleStore } from "../src/agent/lifecycle.js";
import { applyAgentStoreSchema } from "../src/agent/schema.js";
import { AgentSourceEventOutbox } from "../src/agent/source-events.js";
import { openDatabase, type DatabaseHandle } from "../src/db.js";
import { config } from "../src/config.js";
import { indexMessageFts } from "../src/message-search.js";
import { LIST_TEXT_PREVIEW_CHARS } from "../src/message-wire.js";
import { MAX_STORED_HTML_BODY_BYTES, TRUNCATED_BODY_NOTICE } from "../src/message-body-limits.js";
import type { OAuthService } from "../src/oauth.js";
import { markAccountSyncing, unmarkAccountSyncing } from "../src/sync-locks.js";
import { openTaskPayload, taskRow } from "../src/tasks/store.js";

// Fastify's inject stamps a synthetic default of "Host: localhost:80" on
// every request that does not carry an explicit host header. The token-less
// Host allowlist in src/app.ts validates that header against the configured
// port, so the suite pins PORT=80 (hoisted above the src imports so
// src/config.js sees it) and every pre-existing inject-based case stays
// inside the allowlist unchanged. New tests below cover the allowlist
// explicitly with explicit host headers.
vi.hoisted(() => {
  process.env.PORT = "80";
});

const { imapClientForAccount } = vi.hoisted(() => ({ imapClientForAccount: vi.fn() }));

vi.mock("../src/mail.js", async (importOriginal) => {
  const actual = await importOriginal<typeof mailModule>();
  return { ...actual, imapClientForAccount };
});

function readyMailClient() {
  const lock = { release: vi.fn() };
  return {
    usable: true,
    connect: vi.fn(async () => undefined),
    getMailboxLock: vi.fn(async () => lock),
    messageFlagsAdd: vi.fn(async () => undefined),
    messageFlagsRemove: vi.fn(async () => undefined),
    messageMove: vi.fn(async () => ({ uidMap: new Map<number, number>() })),
    logout: vi.fn(async () => undefined),
  };
}

/**
 * Records which mailbox each STORE was issued against, so a test can prove the
 * executor targeted the message's CURRENT position rather than the one staged
 * when the delta was committed.
 */
function recordingMailClient() {
  const stores: Array<{ mailbox: string; uids: number[]; add: string[] }> = [];
  let selected = "";
  const client = {
    usable: true,
    connect: vi.fn(async () => undefined),
    getMailboxLock: vi.fn(async (mailbox: string) => {
      selected = mailbox;
      return { release: vi.fn() };
    }),
    messageFlagsAdd: vi.fn(async (uids: number[], flags: string[]) => {
      stores.push({ mailbox: selected, uids: [...uids], add: [...flags] });
    }),
    messageFlagsRemove: vi.fn(async () => undefined),
    messageMove: vi.fn(async () => ({ uidMap: new Map<number, number>() })),
    logout: vi.fn(async () => undefined),
  };
  return { client, stores };
}

async function createValidPng() {
  return sharp({
    create: {
      width: 16,
      height: 9,
      channels: 3,
      background: { r: 45, g: 119, b: 172 },
    },
  }).png().toBuffer();
}

function uploadBackground(app: FastifyInstance, payload: Buffer, contentType = "image/png") {
  return app.inject({
    method: "POST",
    url: "/api/settings/background",
    headers: {
      "content-type": "application/octet-stream",
      "x-nami-file-name": encodeURIComponent("wallpaper.png"),
      "x-nami-file-content-type": encodeURIComponent(contentType),
    },
    payload,
  });
}

describe("local API", () => {
  let app: FastifyInstance;
  let db: DatabaseHandle;
  let backgroundDirectory: string;
  let refreshIntervalChanges: number[];

  beforeEach(async () => {
    db = openDatabase(":memory:");
    backgroundDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "nami-mail-settings-"));
    refreshIntervalChanges = [];
    app = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 7),
      backgroundDirectory,
      onRefreshIntervalChanged: (refreshIntervalSeconds) => refreshIntervalChanges.push(refreshIntervalSeconds),
    });
  });

  afterEach(async () => {
    await app.close();
    db.close();
    fs.rmSync(backgroundDirectory, { recursive: true, force: true });
  });

  it("reports a healthy local service", async () => {
    const response = await app.inject({ method: "GET", url: "/api/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, service: "nami-mail" });
    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
  });

  it("frames nothing, but still forbids being framed", async () => {
    const response = await app.inject({ method: "GET", url: "/api/health" });
    const policy = String(response.headers["content-security-policy"]);
    // S2 replaced the PDF iframe with a composed drawer, so the blob: exception
    // `frame-src` needed is gone; `frame-ancestors` is the directive that
    // protects the app itself and must not move.
    expect(policy).toContain("frame-src 'none'");
    expect(policy).not.toContain("frame-src blob:");
    expect(policy).toContain("frame-ancestors 'none'");
  });

  it("lets only the Gravatar proxy choose its own cache policy", async () => {
    // The blanket `no-store` on `/api/` would make the proxy re-fetch the same
    // immutable avatar for every message, so that one prefix is exempt.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2]), { status: 200, headers: { "content-type": "image/png" } })));
    try {
      const avatar = await app.inject({ method: "GET", url: `/api/avatars/gravatar/${"b".repeat(32)}` });
      expect(avatar.statusCode).toBe(200);
      expect(avatar.headers["cache-control"]).toBe("public, max-age=604800, immutable");
      expect(avatar.headers["pragma"]).toBeUndefined();

      // Everything else keeps the safe default, including the image proxy
      // (asserted in image-proxy-route.test.ts).
      const settings = await app.inject({ method: "GET", url: "/api/settings" });
      expect(settings.headers["cache-control"]).toBe("no-store");
      expect(settings.headers["pragma"]).toBe("no-cache");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects confirmation decisions without the auto-reply engine", async () => {
    const unavailable = await app.inject({
      method: "POST",
      url: "/api/agent/confirmations/confirmation-1",
      payload: { decision: "approve" },
    });
    const malformed = await app.inject({
      method: "POST",
      url: "/api/agent/confirmations/confirmation-1",
      payload: { decision: "approved" },
    });

    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({ ok: false, code: "auto_reply_unavailable" });
    expect(malformed.statusCode).toBe(400);
  });

it("keeps an Agent stream running after the client closes its response", async () => {
    let markComplete!: () => void;
    const streamCompleted = new Promise<void>((resolve) => { markComplete = resolve; });
    const agentService = {
      start: () => undefined,
      close: async () => undefined,
      async *streamMessage(_conversationId: string, _input: unknown, signal?: AbortSignal) {
        // Outlives the client: yield once, wait longer than the client stays
        // connected, then finish. If the route cancelled the run on close,
        // this generator would never reach the final events.
        signal?.addEventListener("abort", () => undefined);
        yield { type: "status", message: "Streaming" };
        await new Promise<void>((resolve) => setTimeout(resolve, 150));
        yield { type: "text_delta", delta: "still working" };
        yield { type: "completed", reason: "stop" };
        markComplete();
      },
    };
    const streamingApp = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 7),
      backgroundDirectory,
      agentService: agentService as never,
    }, { localApiAccessToken: desktopSessionToken });
    await streamingApp.listen({ host: "127.0.0.1", port: 0 });
    const address = streamingApp.server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener.");

    try {
      await new Promise<void>((resolve, reject) => {
        const client = httpRequest({
          hostname: "127.0.0.1",
          port: address.port,
          method: "POST",
          path: "/api/agent/conversations/conversation-1/messages",
          headers: { "content-type": "application/json", "x-nami-api-token": desktopSessionToken },
        }, (response) => {
          response.once("data", () => {
            client.destroy();
            resolve();
          });
        });
        client.on("error", () => undefined);
        client.once("error", reject);
        client.end(JSON.stringify({
          content: "Stream this request",
          providerId: "provider-1",
          mode: "agent",
          scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
          context: {},
        }));
      });
      await Promise.race([
        streamCompleted,
        new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error("Closing the response stopped the Agent stream.")), 1_000)),
      ]);
    } finally {
      await streamingApp.close();
    }
  });

  it("persists the completed Agent turn when the client closes mid-stream", async () => {
    const serviceMasterKey = Buffer.alloc(32, 7);
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, 'custom', 'Demo', 'encrypted', 'imap.example.test', 993, 1,
        'smtp.example.test', 465, 1, 'email', 'connected', ?)
    `).run("agent-disconnect", "disconnect@example.test", now);
    applyAgentStoreSchema(db, "2026-08-10T00:00:00.000Z");
    const lifecycle = new AccountLifecycleStore(db, serviceMasterKey);
    const sourceEvents = new AgentSourceEventOutbox(db, serviceMasterKey, lifecycle);
    const agentService = new AgentService({ db, masterKey: serviceMasterKey, lifecycle, sourceEvents });
    try {
      const provider = agentService.createProvider({
        label: "Local test provider",
        kind: "ollama",
        endpoint: "http://127.0.0.1:11434/v1",
        model: "test-model",
        timeoutMs: 30_000,
        allowCloudMailContent: false,
        makeDefault: true,
      });
      const conversation = agentService.createConversation({
        providerId: provider.id,
        scope: { mode: "selected_account", accountIds: ["agent-disconnect"], messageIds: [] },
      });
      const internals = agentService as unknown as {
        rag: { search: (...arguments_: unknown[]) => Promise<unknown[]> };
        runtime: { streamChat: (input: unknown) => AsyncIterable<unknown> };
      };
      vi.spyOn(internals.rag, "search").mockResolvedValue([]);
      vi.spyOn(internals.runtime, "streamChat").mockImplementation(async function* () {
        yield { type: "text_delta", delta: "First half. " };
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
        yield { type: "text_delta", delta: "Second half." };
        yield { type: "completed", reason: "stop" };
      });

      const streamingApp = await buildApp({ db, masterKey: serviceMasterKey, backgroundDirectory, agentService }, { localApiAccessToken: desktopSessionToken });
      await streamingApp.listen({ host: "127.0.0.1", port: 0 });
      const address = streamingApp.server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener.");

      try {
        await new Promise<void>((resolve, reject) => {
          const client = httpRequest({
            hostname: "127.0.0.1",
            port: address.port,
            method: "POST",
            path: `/api/agent/conversations/${conversation.id}/messages`,
            headers: { "content-type": "application/json", "x-nami-api-token": desktopSessionToken },
          }, (response) => {
            response.once("data", () => {
              // The user moved away from the assistant panel mid-generation.
              client.destroy();
              resolve();
            });
          });
          client.on("error", () => undefined);
          client.once("error", reject);
          client.end(JSON.stringify({
            content: "Keep going",
            providerId: provider.id,
            mode: "agent",
            scope: conversation.scope,
            context: {},
          }));
        });

        const deadline = Date.now() + 10_000;
        let lastMessage: { role: string; content: string; state?: string } | undefined;
        let roles: string[] = [];
        while (Date.now() < deadline) {
          const response = await streamingApp.inject({ method: "GET", url: `/api/agent/conversations/${conversation.id}`, headers: { "x-nami-api-token": desktopSessionToken } });
          const conversationSnapshot = response.json();
          roles = conversationSnapshot.messages.map((message: { role: string }) => message.role);
          lastMessage = conversationSnapshot.messages[conversationSnapshot.messages.length - 1];
          // The run publishes an in-flight streaming assistant snapshot while it
          // is still answering; wait for the persisted, complete reply instead.
          if (roles[roles.length - 1] === "assistant" && lastMessage?.state === "complete") break;
          await new Promise<void>((resolve) => setTimeout(resolve, 150));
        }

        expect(roles).toEqual(["user", "assistant"]);
        expect(lastMessage).toMatchObject({ role: "assistant", content: "First half. Second half.", state: "complete" });
      } finally {
        await streamingApp.close();
      }
    } finally {
      agentService.close();
      vi.restoreAllMocks();
    }
  });

  it("accepts attachment metadata with a desktop file path and persists it with the turn", async () => {
    const serviceMasterKey = Buffer.alloc(32, 7);
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, 'custom', 'Demo', 'encrypted', 'imap.example.test', 993, 1,
        'smtp.example.test', 465, 1, 'email', 'connected', ?)
    `).run("agent-attach", "attach@example.test", now);
    applyAgentStoreSchema(db, "2026-08-10T00:00:00.000Z");
    const lifecycle = new AccountLifecycleStore(db, serviceMasterKey);
    const sourceEvents = new AgentSourceEventOutbox(db, serviceMasterKey, lifecycle);
    const agentService = new AgentService({ db, masterKey: serviceMasterKey, lifecycle, sourceEvents });
    try {
      const provider = agentService.createProvider({
        label: "Local test provider",
        kind: "ollama",
        endpoint: "http://127.0.0.1:11434/v1",
        model: "test-model",
        timeoutMs: 30_000,
        allowCloudMailContent: false,
        makeDefault: true,
      });
      const conversation = agentService.createConversation({
        providerId: provider.id,
        scope: { mode: "selected_account", accountIds: ["agent-attach"], messageIds: [] },
      });
      const internals = agentService as unknown as {
        runtime: { streamChat: (input: unknown) => AsyncIterable<unknown> };
      };
      vi.spyOn(internals.runtime, "streamChat").mockImplementation(async function* () {
        yield { type: "text_delta", delta: "Done." };
        yield { type: "completed", reason: "stop" };
      });

      const streamingApp = await buildApp({ db, masterKey: serviceMasterKey, backgroundDirectory, agentService });
      try {
        const attachments = [
          {
            name: "report.pdf",
            type: "application/pdf",
            token: "out_00000000-0000-4000-8000-000000000000",
            accountId: "agent-attach",
            path: "C:\\Users\\demo\\AppData\\extracted\\report.pdf",
            text: "Quarterly figures.\nRevenue is up.",
          },
        ];
        const post = await streamingApp.inject({
          method: "POST",
          url: `/api/agent/conversations/${conversation.id}/messages`,
          payload: {
            content: "Analyze this PDF",
            providerId: provider.id,
            mode: "agent",
            scope: conversation.scope,
            context: {},
            attachments,
          },
        });
        expect(post.statusCode).toBe(200);

        const snapshot = await streamingApp.inject({ method: "GET", url: `/api/agent/conversations/${conversation.id}` });
        const userMessage = snapshot.json().messages.find((message: { role: string }) => message.role === "user");
        // The transcript returns attachment metadata for chips but strips the
        // model-facing extracted text from the payload.
        expect(userMessage.attachments).toEqual(attachments.map(({ text: _text, ...rest }) => rest));
        expect(userMessage.attachments[0].text).toBeUndefined();
        // The persisted transcript keeps the clean user text; the file dump
        // must not leak into the visible message content.
        expect(userMessage.content).toBe("Analyze this PDF");
        expect(userMessage.content).not.toContain("[file:");
      } finally {
        await streamingApp.close();
      }
    } finally {
      agentService.close();
      vi.restoreAllMocks();
    }
  });

  it("accepts referenced mail with the turn, persists it, and rejects more than eight references", async () => {
    const serviceMasterKey = Buffer.alloc(32, 7);
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, 'custom', 'Demo', 'encrypted', 'imap.example.test', 993, 1,
        'smtp.example.test', 465, 1, 'email', 'connected', ?)
    `).run("agent-refs", "refs@example.test", now);
    applyAgentStoreSchema(db, "2026-08-10T00:00:00.000Z");
    const lifecycle = new AccountLifecycleStore(db, serviceMasterKey);
    const sourceEvents = new AgentSourceEventOutbox(db, serviceMasterKey, lifecycle);
    const agentService = new AgentService({ db, masterKey: serviceMasterKey, lifecycle, sourceEvents });
    try {
      const provider = agentService.createProvider({
        label: "Local test provider",
        kind: "ollama",
        endpoint: "http://127.0.0.1:11434/v1",
        model: "test-model",
        timeoutMs: 30_000,
        allowCloudMailContent: false,
        makeDefault: true,
      });
      const conversation = agentService.createConversation({
        providerId: provider.id,
        scope: { mode: "selected_account", accountIds: ["agent-refs"], messageIds: [] },
      });
      const internals = agentService as unknown as {
        runtime: { streamChat: (input: unknown) => AsyncIterable<unknown> };
      };
      vi.spyOn(internals.runtime, "streamChat").mockImplementation(async function* () {
        yield { type: "completed", reason: "stop" };
      });

      const streamingApp = await buildApp({ db, masterKey: serviceMasterKey, backgroundDirectory, agentService });
      try {
        const references = [
          { id: "message-ref-a", subject: "Quarterly report" },
          { id: "message-ref-b" },
        ];
        const post = await streamingApp.inject({
          method: "POST",
          url: `/api/agent/conversations/${conversation.id}/messages`,
          payload: {
            content: "Summarize the referenced mail",
            providerId: provider.id,
            mode: "agent",
            scope: conversation.scope,
            context: {},
            references,
          },
        });
        expect(post.statusCode).toBe(200);

        const deadline = Date.now() + 10_000;
        let persisted: { content?: string; references?: Array<{ id: string; subject?: string }> } | undefined;
        while (Date.now() < deadline) {
          const snapshot = await streamingApp.inject({ method: "GET", url: `/api/agent/conversations/${conversation.id}` });
          persisted = snapshot.json().messages.find((message: { role: string }) => message.role === "user");
          if (persisted?.references) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 150));
        }
        expect(persisted?.references).toEqual(references);
        expect(persisted?.content).toBe("Summarize the referenced mail");

        const tooMany = await streamingApp.inject({
          method: "POST",
          url: `/api/agent/conversations/${conversation.id}/messages`,
          payload: {
            content: "Too many",
            providerId: provider.id,
            mode: "agent",
            scope: conversation.scope,
            context: {},
            references: Array.from({ length: 9 }, (_, index) => ({ id: `ref-${index}` })),
          },
        });
        expect(tooMany.statusCode).toBe(400);
      } finally {
        await streamingApp.close();
      }
    } finally {
      agentService.close();
      vi.restoreAllMocks();
    }
  });

  it("rejects agent messages with unknown attachment keys", async () => {
    const serviceMasterKey = Buffer.alloc(32, 7);
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, 'custom', 'Demo', 'encrypted', 'imap.example.test', 993, 1,
        'smtp.example.test', 465, 1, 'email', 'connected', ?)
    `).run("agent-reject", "reject@example.test", now);
    applyAgentStoreSchema(db, "2026-08-10T00:00:00.000Z");
    const lifecycle = new AccountLifecycleStore(db, serviceMasterKey);
    const sourceEvents = new AgentSourceEventOutbox(db, serviceMasterKey, lifecycle);
    const agentService = new AgentService({ db, masterKey: serviceMasterKey, lifecycle, sourceEvents });
    try {
      const provider = agentService.createProvider({
        label: "Local test provider",
        kind: "ollama",
        endpoint: "http://127.0.0.1:11434/v1",
        model: "test-model",
        timeoutMs: 30_000,
        allowCloudMailContent: false,
        makeDefault: true,
      });
      const conversation = agentService.createConversation({
        providerId: provider.id,
        scope: { mode: "selected_account", accountIds: ["agent-reject"], messageIds: [] },
      });
      const streamingApp = await buildApp({ db, masterKey: serviceMasterKey, backgroundDirectory, agentService });
      try {
        const post = await streamingApp.inject({
          method: "POST",
          url: `/api/agent/conversations/${conversation.id}/messages`,
          payload: {
            content: "Analyze this PDF",
            providerId: provider.id,
            mode: "agent",
            scope: conversation.scope,
            context: {},
            attachments: [{ name: "report.pdf", type: "application/pdf", exploded: true }],
          },
        });
        expect(post.statusCode).toBe(400);
        expect(post.json().message).toContain("Unrecognized key");
      } finally {
        await streamingApp.close();
      }
    } finally {
      agentService.close();
      vi.restoreAllMocks();
    }
  });

  it("requires a desktop capability token for local API routes while preserving health and OAuth callbacks", async () => {
    const protectedApp = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 7),
      backgroundDirectory,
    }, { localApiAccessToken: desktopSessionToken });
    try {
      const health = await protectedApp.inject({ method: "GET", url: "/api/health" });
      const unauthorized = await protectedApp.inject({ method: "GET", url: "/api/accounts" });
      const wrongToken = await protectedApp.inject({
        method: "GET",
        url: "/api/accounts",
        headers: { "x-nami-api-token": "wrong-token" },
      });
      const authorized = await protectedApp.inject({
        method: "GET",
        url: "/api/accounts",
        headers: { "x-nami-api-token": desktopSessionToken },
      });
      const oauthCallback = await protectedApp.inject({
        method: "GET",
        url: "/api/oauth/google/callback?state=untrusted",
      });

      expect(health.statusCode).toBe(200);
      expect(unauthorized.statusCode).toBe(401);
      expect(unauthorized.json()).toMatchObject({ ok: false, code: "local_api_unauthorized" });
      expect(unauthorized.body).not.toContain(desktopSessionToken);
      expect(wrongToken.statusCode).toBe(401);
      expect(authorized.statusCode).toBe(200);
      expect(oauthCallback.statusCode).not.toBe(401);
    } finally {
      await protectedApp.close();
    }
  });

  it("rejects non-loopback peers when no local API token is configured", async () => {
    const unprotectedApp = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 7),
      backgroundDirectory,
    });
    try {
      const loopback = await unprotectedApp.inject({ method: "GET", url: "/api/accounts" });
      const ipv4Mapped = await unprotectedApp.inject({
        method: "GET",
        url: "/api/accounts",
        remoteAddress: "::ffff:127.0.0.1",
      });
      const lan = await unprotectedApp.inject({
        method: "GET",
        url: "/api/accounts",
        remoteAddress: "10.0.0.7",
      });

      expect(loopback.statusCode).toBe(200);
      expect(ipv4Mapped.statusCode).toBe(200);
      expect(lan.statusCode).toBe(401);
      expect(lan.json()).toMatchObject({ ok: false, code: "local_api_unauthorized" });
    } finally {
      await unprotectedApp.close();
    }
  });

  it("accepts token-less requests whose Host header names this server's own loopback authority", async () => {
    // Regression guard: the Host allowlist must not lock browser-only
    // development out of its own local API. Every loopback authority form —
    // IPv4, the localhost name in any case, and the bracketed IPv6 form — is
    // accepted on the configured port.
    const ipv4 = await app.inject({ method: "GET", url: "/api/accounts", headers: { host: `127.0.0.1:${config.port}` } });
    const localhost = await app.inject({ method: "GET", url: "/api/accounts", headers: { host: `localhost:${config.port}` } });
    const upperCase = await app.inject({ method: "GET", url: "/api/accounts", headers: { host: `LOCALHOST:${config.port}` } });
    const ipv6 = await app.inject({ method: "GET", url: "/api/accounts", headers: { host: `[::1]:${config.port}` } });

    expect(ipv4.statusCode).toBe(200);
    expect(localhost.statusCode).toBe(200);
    expect(upperCase.statusCode).toBe(200);
    expect(ipv6.statusCode).toBe(200);
  });

  it("rejects token-less requests with a foreign or mismatched Host header", async () => {
    // DNS rebinding presents a loopback socket peer while the browser keeps
    // the attacker's authority in the Host header, so anything that is not
    // exactly this server's own loopback authority on the configured port is
    // refused (403, local_api_forbidden_host).
    for (const host of [
      `evil.example:${config.port}`,
      `rebound.attacker.example:${config.port}`,
      `127.0.0.1:${config.port + 1}`,
      `[::1]:${config.port + 1}`,
      "localhost",
    ]) {
      const response = await app.inject({ method: "GET", url: "/api/accounts", headers: { host } });
      expect(response.statusCode, `host ${host}`).toBe(403);
      expect(response.json()).toMatchObject({ ok: false, code: "local_api_forbidden_host" });
    }
  });

  it("never applies the Host allowlist to requests carrying the desktop token", async () => {
    // Desktop mode authenticates with a per-boot capability token; its
    // behavior must not change with the Host header at all.
    const protectedApp = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 7),
      backgroundDirectory,
    }, { localApiAccessToken: desktopSessionToken });
    try {
      const authorized = await protectedApp.inject({
        method: "GET",
        url: "/api/accounts",
        headers: { host: `evil.example:${config.port}`, "x-nami-api-token": desktopSessionToken },
      });
      const missingToken = await protectedApp.inject({
        method: "GET",
        url: "/api/accounts",
        headers: { host: `evil.example:${config.port}` },
      });

      expect(authorized.statusCode).toBe(200);
      expect(missingToken.statusCode).toBe(401);
      expect(missingToken.json()).toMatchObject({ ok: false, code: "local_api_unauthorized" });
    } finally {
      await protectedApp.close();
    }
  });

  it("starts with no accounts and never exposes credentials", async () => {
    const response = await app.inject({ method: "GET", url: "/api/accounts" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
    expect(response.body).not.toContain("password");
  });

  it("surfaces a persisted sync warning on the account row", async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, 'custom', 'Demo', 'encrypted', 'imap.example.test', 993, 1,
        'smtp.example.test', 465, 1, 'email', 'connected', ?)
    `).run("warning-demo", "warning@example.test", now);
    db.prepare("UPDATE accounts SET last_sync_warning_code = 'sync_limit' WHERE id = ?").run("warning-demo");

    const response = await app.inject({ method: "GET", url: "/api/accounts" });
    const accounts = response.json() as Array<Record<string, unknown>>;
    const account = accounts.find((row) => row.id === "warning-demo");

    expect(response.statusCode).toBe(200);
    expect(account).toMatchObject({
      id: "warning-demo",
      status: "connected",
      lastErrorCode: null,
      lastSyncWarningCode: "sync_limit",
    });
  });

  it("exposes the in-memory syncing flag on account rows", async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, 'custom', 'Demo', 'encrypted', 'imap.example.test', 993, 1,
        'smtp.example.test', 465, 1, 'email', 'error', ?)
    `).run("syncing-demo", "syncing@example.test", now);

    const syncFlag = (response: { json: () => unknown }) => {
      const accounts = response.json() as Array<Record<string, unknown>>;
      return accounts.find((row) => row.id === "syncing-demo")?.syncing;
    };

    const idle = await app.inject({ method: "GET", url: "/api/accounts" });
    expect(syncFlag(idle)).toBe(false);

    markAccountSyncing("syncing-demo");
    try {
      const busy = await app.inject({ method: "GET", url: "/api/accounts" });
      expect(syncFlag(busy)).toBe(true);
    } finally {
      unmarkAccountSyncing("syncing-demo");
    }

    const after = await app.inject({ method: "GET", url: "/api/accounts" });
    expect(syncFlag(after)).toBe(false);
  });

  it("returns complete provider onboarding metadata without adding form fields", async () => {
    const response = await app.inject({ method: "GET", url: "/api/providers" });
    const providers = response.json() as Array<Record<string, unknown>>;
    const gmail = providers.find((provider) => provider.id === "gmail");

    expect(response.statusCode).toBe(200);
    expect(gmail).toMatchObject({
      family: "google",
      priority: "P0",
      authMethods: ["app-password", "oauth2"],
      recommendedAuthMethod: "app-password",
      credentialName: "16 位应用专用密码",
      usernameMode: "email",
      oauthProvider: "google",
      oauthAvailable: false,
      capabilities: { imap: true, smtp: true, apis: ["gmail-api"] },
      imap: { host: "imap.gmail.com", port: 993, transport: "tls" },
      smtp: { host: "smtp.gmail.com", port: 465, transport: "tls" },
    });
    expect(gmail?.setupSteps).toHaveLength(3);
    expect(gmail?.helpUrl).toMatch(/^https:\/\//);
  });

  it("rejects malformed account input before any network connection", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/accounts",
      payload: { email: "not-an-email", password: "secret" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false });
  });

  it("discovers Microsoft OAuth capability without treating a password as a login path", async () => {
    const discovery = await app.inject({
      method: "POST",
      url: "/api/accounts/discover",
      payload: { email: "person@outlook.com" },
    });
    const passwordTest = await app.inject({
      method: "POST",
      url: "/api/accounts/test",
      payload: { email: "person@outlook.com", password: "not-a-real-password" },
    });
    const addAccount = await app.inject({
      method: "POST",
      url: "/api/accounts",
      payload: { email: "person@outlook.com", password: "not-a-real-password" },
    });
    const discoveryBody = discovery.json() as Record<string, unknown>;

    expect(discovery.statusCode).toBe(200);
    expect(discoveryBody).toMatchObject({
      ok: true,
      oauthProvider: "microsoft",
      provider: { family: "microsoft", recommendedAuthMethod: "oauth2" },
    });
    expect(typeof discoveryBody.oauthAvailable).toBe("boolean");
    expect(passwordTest.statusCode).toBe(422);
    expect(passwordTest.json()).toMatchObject({ ok: false, code: "oauth_required" });
    expect(addAccount.statusCode).toBe(422);
    expect(addAccount.json()).toMatchObject({ ok: false, code: "oauth_required" });
  });

  it("treats a Microsoft 365 tenant default domain as an OAuth-only mailbox", async () => {
    const email = "member@contoso.onmicrosoft.com";
    const discovery = await app.inject({
      method: "POST",
      url: "/api/accounts/discover",
      payload: { email },
    });
    const passwordTest = await app.inject({
      method: "POST",
      url: "/api/accounts/test",
      payload: { email, password: "not-a-real-password" },
    });

    expect(discovery.statusCode).toBe(200);
    expect(discovery.json()).toMatchObject({
      ok: true,
      oauthProvider: "microsoft",
      provider: {
        name: "Microsoft 365",
        family: "microsoft",
        source: "preset",
        confidence: "high",
        smtp: { host: "smtp.office365.com", port: 587, transport: "starttls" },
      },
    });
    expect(passwordTest.statusCode).toBe(422);
    expect(passwordTest.json()).toMatchObject({ ok: false, code: "oauth_required" });
  });

  it("keeps OAuth start requests bodyless and exposes safe unavailable states", async () => {
    const malformed = await app.inject({
      method: "POST",
      url: "/api/oauth/google/start",
      payload: { email: "untrusted@example.com" },
    });
    const unavailable = await app.inject({
      method: "POST",
      url: "/api/oauth/google/start",
      payload: {},
    });
    const invalidAttempt = await app.inject({ method: "GET", url: "/api/oauth/attempts/not-a-uuid" });

    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ ok: false, code: "invalid_argument" });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({ ok: false, code: "oauth_not_configured" });
    expect(invalidAttempt.statusCode).toBe(400);
    expect(invalidAttempt.json()).toMatchObject({ ok: false, code: "invalid_argument" });
  });

  it("does not issue a Microsoft authorization URL when its IPv6 callback bridge is unavailable", async () => {
    let startCalled = false;
    const oauthService = {
      isConfigured: () => true,
      start: async () => {
        startCalled = true;
        return { attemptId: "attempt-id", authorizationUrl: "https://login.microsoftonline.com/example", expiresAt: new Date().toISOString() };
      },
    } as unknown as OAuthService;
    const unavailableApp = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 7),
      backgroundDirectory,
      oauthService,
      microsoftOAuthCallbackUnavailable: "Microsoft 安全登录暂不可用：无法启动本机 IPv6 授权回调。",
    });

    try {
      const response = await unavailableApp.inject({ method: "POST", url: "/api/oauth/microsoft/start", payload: {} });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ ok: false, code: "oauth_callback_unavailable" });
      expect(startCalled).toBe(false);
    } finally {
      await unavailableApp.close();
    }
  });

  it("rejects manual plaintext transport before any mailbox connection", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/accounts/manual",
      payload: {
        email: "person@example.com",
        password: "secret",
        imap: { host: "imap.example.com", port: 143, transport: "plain" },
        smtp: { host: "smtp.example.com", port: 25, transport: "plain" },
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false, code: "invalid_argument" });
  });

  it("returns JSON for unknown API routes", async () => {
    const response = await app.inject({ method: "GET", url: "/api/does-not-exist" });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ ok: false, message: "接口不存在。" });
  });

  it("returns complete default settings without exposing local storage details", async () => {
    const response = await app.inject({ method: "GET", url: "/api/settings" });
    const settings = response.json();

    expect(response.statusCode).toBe(200);
    expect(settings).toMatchObject({
      theme: "system",
      locale: "zh-CN",
      backgroundPreset: "none",
      backgroundIntensity: 80,
      notificationsEnabled: true,
      notifyWhenFocused: false,
      notificationSound: "soft",
      refreshIntervalSeconds: 60,
      closeBehavior: "ask",
      customBackgroundUrl: null,
      syncMessageLimit: 2000,
      effectiveSyncMessageLimit: 2000,
    });
    expect(settings).not.toHaveProperty("customBackgroundFilename");
    expect(response.body).not.toContain(backgroundDirectory);
    expect(Number.isNaN(Date.parse(settings.updatedAt))).toBe(false);
  });

  it("reports the env-overridden sync limit separately from the stored picker value", async () => {
    const previous = process.env.SYNC_MESSAGE_LIMIT;
    try {
      process.env.SYNC_MESSAGE_LIMIT = "3000";
      const response = await app.inject({ method: "GET", url: "/api/settings" });
      const settings = response.json();

      expect(response.statusCode).toBe(200);
      // The stored picker value is unchanged; only the effective value reflects
      // the SYNC_MESSAGE_LIMIT override.
      expect(settings).toMatchObject({ syncMessageLimit: 2000, effectiveSyncMessageLimit: 3000 });
    } finally {
      if (previous === undefined) delete process.env.SYNC_MESSAGE_LIMIT;
      else process.env.SYNC_MESSAGE_LIMIT = previous;
    }
  });

  it("persists a valid settings patch", async () => {
    const patch = {
      theme: "dark",
      locale: "en-us",
      backgroundPreset: "night",
      backgroundIntensity: 72,
      notificationsEnabled: false,
      notifyWhenFocused: true,
      notificationSound: "bright",
      refreshIntervalSeconds: 180,
      closeBehavior: "tray",
    } as const;
    const update = await app.inject({ method: "PATCH", url: "/api/settings", payload: patch });
    const persisted = await app.inject({ method: "GET", url: "/api/settings" });
    const expected = { ...patch, locale: "en-US" };

    expect(update.statusCode).toBe(200);
    expect(update.json()).toMatchObject(expected);
    expect(persisted.statusCode).toBe(200);
    expect(persisted.json()).toMatchObject(expected);
    expect(refreshIntervalChanges).toEqual([180]);
  });

  it("notifies the embedded runtime only after a successful refresh interval update", async () => {
    const themeOnly = await app.inject({ method: "PATCH", url: "/api/settings", payload: { theme: "dark" } });
    const invalid = await app.inject({ method: "PATCH", url: "/api/settings", payload: { refreshIntervalSeconds: 45 } });
    const interval = await app.inject({ method: "PATCH", url: "/api/settings", payload: { refreshIntervalSeconds: 30 } });

    expect(themeOnly.statusCode).toBe(200);
    expect(invalid.statusCode).toBe(400);
    expect(interval.statusCode).toBe(200);
    expect(refreshIntervalChanges).toEqual([30]);
  });

  it("rejects invalid settings enums, ranges, and unconfigured custom backgrounds", async () => {
    const invalidPatches = [
      { theme: "sepia" },
      { locale: "not a locale" },
      { locale: "fr-FR" },
      { backgroundPreset: "aurora" },
      { backgroundIntensity: -1 },
      // The intensity range is 0-100, so the boundary one past the top is 101.
      { backgroundIntensity: 101 },
      { notificationSound: "unknown-sound" },
      { refreshIntervalSeconds: 45 },
      { closeBehavior: "minimize" },
      { unknownSetting: true },
      { backgroundPreset: "custom" },
    ];

    for (const payload of invalidPatches) {
      const response = await app.inject({ method: "PATCH", url: "/api/settings", payload });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ ok: false });
    }

    const settings = await app.inject({ method: "GET", url: "/api/settings" });
    expect(settings.json()).toMatchObject({
      theme: "system",
      backgroundPreset: "none",
      backgroundIntensity: 80,
      notificationSound: "soft",
      refreshIntervalSeconds: 60,
      closeBehavior: "ask",
    });
  });

  it("uses the persisted interface locale for OAuth callback pages without rendering callback values", async () => {
    const localeUpdate = await app.inject({ method: "PATCH", url: "/api/settings", payload: { locale: "en-US" } });
    const failedCallback = await app.inject({
      method: "GET",
      url: "/api/oauth/unsupported/callback?code=authorization-code-secret&state=oauth-state-secret",
    });
    const oauthService = {
      finish: async () => ({ status: "success" }),
    } as unknown as OAuthService;
    const successfulCallbackApp = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 7),
      backgroundDirectory,
      oauthService,
      oauthCallbackOrigin: "http://127.0.0.1:43125",
    });

    try {
      const successfulCallback = await successfulCallbackApp.inject({
        method: "GET",
        url: "/api/oauth/google/callback?code=authorization-code-secret&state=oauth-state-secret",
      });

      expect(localeUpdate.statusCode).toBe(200);
      expect(failedCallback.statusCode).toBe(404);
      expect(failedCallback.headers["content-type"]).toContain("text/html");
      expect(failedCallback.body).toContain('lang="en-US"');
      expect(failedCallback.body).toContain("Nami Mail authorization not completed");
      expect(successfulCallback.statusCode).toBe(200);
      expect(successfulCallback.body).toContain('lang="en-US"');
      expect(successfulCallback.body).toContain("Nami Mail authorization complete");
      for (const response of [failedCallback, successfulCallback]) {
        expect(response.body).not.toContain("authorization-code-secret");
        expect(response.body).not.toContain("oauth-state-secret");
      }
    } finally {
      await successfulCallbackApp.close();
    }
  });

  it("stores a binary PNG as WebP behind a fixed API route without exposing the file path", async () => {
    const validPng = await createValidPng();
    const upload = await uploadBackground(app, validPng);
    const settings = upload.json();

    expect(upload.statusCode).toBe(201);
    expect(settings).toMatchObject({ backgroundPreset: "custom" });
    expect(settings.customBackgroundUrl).toMatch(/^\/api\/settings\/background-image\?v=.+/);
    expect(JSON.stringify(settings)).not.toContain(backgroundDirectory);
    expect(JSON.stringify(settings)).not.toContain("custom-background-");
    expect(fs.readdirSync(backgroundDirectory)).toEqual([expect.stringMatching(/^custom-background-[a-f0-9-]+\.webp$/)]);

    const image = await app.inject({ method: "GET", url: settings.customBackgroundUrl });
    expect(image.statusCode).toBe(200);
    expect(image.headers["content-type"]).toContain("image/webp");
    expect(image.headers["cache-control"]).toBe("no-store");
    const metadata = await sharp(image.rawPayload).metadata();
    expect(metadata).toMatchObject({ format: "webp", width: 16, height: 9 });

    const persisted = await app.inject({ method: "GET", url: "/api/settings" });
    expect(persisted.json()).toMatchObject({
      backgroundPreset: "custom",
      customBackgroundUrl: settings.customBackgroundUrl,
    });
    expect(persisted.body).not.toContain(backgroundDirectory);
  });

  it("resizes large background images while preserving their aspect ratio", async () => {
    const source = await sharp({
      create: {
        width: 5000,
        height: 1000,
        channels: 3,
        background: { r: 45, g: 119, b: 172 },
      },
    }).png().toBuffer();

    const upload = await uploadBackground(app, source);
    const settings = upload.json();
    const image = await app.inject({ method: "GET", url: settings.customBackgroundUrl });
    const metadata = await sharp(image.rawPayload).metadata();

    expect(upload.statusCode).toBe(201);
    expect(image.headers["content-type"]).toContain("image/webp");
    expect(metadata).toMatchObject({ format: "webp", width: 3840, height: 768 });
  });

  it("accepts a wallpaper larger than the legacy 20 MB limit and normalizes it", async () => {
    const source = await sharp({
      create: {
        width: 3200,
        height: 2400,
        channels: 3,
        background: { r: 45, g: 119, b: 172 },
      },
    }).png({ compressionLevel: 0 }).toBuffer();

    expect(source.byteLength).toBeGreaterThan(20 * 1024 * 1024);
    expect(source.byteLength).toBeLessThan(MAX_BACKGROUND_UPLOAD_BYTES);

    const upload = await uploadBackground(app, source);
    const settings = upload.json();
    const image = await app.inject({ method: "GET", url: settings.customBackgroundUrl });
    const metadata = await sharp(image.rawPayload).metadata();

    expect(upload.statusCode).toBe(201);
    expect(image.headers["content-type"]).toContain("image/webp");
    expect(metadata).toMatchObject({ format: "webp", width: 3200, height: 2400 });
  });

  it("rejects invalid, mismatched, and oversized binary background uploads without replacing a saved background", async () => {
    const validPng = await createValidPng();
    const initialUpload = await uploadBackground(app, validPng);
    const settingsBefore = initialUpload.json();
    const filesBefore = fs.readdirSync(backgroundDirectory);
    const fake = await uploadBackground(app, Buffer.from("not an image"));
    const mismatchedType = await uploadBackground(app, validPng, "image/jpeg");
    const oversized = await uploadBackground(app, Buffer.alloc(MAX_BACKGROUND_UPLOAD_BYTES + 1));

    expect(initialUpload.statusCode).toBe(201);
    expect(fake.statusCode).toBe(400);
    expect(fake.json()).toMatchObject({ ok: false });
    expect(mismatchedType.statusCode).toBe(400);
    expect(mismatchedType.json()).toMatchObject({ ok: false });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json()).toEqual({ ok: false, code: "payload_too_large", message: "背景图片不能超过 50 MB。" });
    expect(fs.readdirSync(backgroundDirectory)).toEqual(filesBefore);

    const settings = await app.inject({ method: "GET", url: "/api/settings" });
    expect(settings.json()).toEqual(settingsBefore);
  });

  // The octet-stream parser is global, but its size ceiling must not be: the
  // upload routes raise their own (see the background cases above and the
  // outbound-attachment route suite), and every other route falls back to the
  // 3 MB server-wide bodyLimit instead of inheriting the upload ceiling.
  it("caps octet-stream bodies on routes that never accept an upload", async () => {
    const oversized = Buffer.alloc(4 * 1024 * 1024);
    const withinLimit = Buffer.alloc(2 * 1024 * 1024);

    const rejected = await app.inject({
      method: "DELETE",
      url: "/api/outbound-attachments",
      headers: { "content-type": "application/octet-stream" },
      payload: oversized,
    });
    const accepted = await app.inject({
      method: "DELETE",
      url: "/api/outbound-attachments",
      headers: { "content-type": "application/octet-stream" },
      payload: withinLimit,
    });

    expect(rejected.statusCode).toBe(413);
    // Under the ceiling the body reaches the handler, which then rejects the
    // payload on its own schema rather than on its size.
    expect(accepted.statusCode).toBe(400);
    expect(accepted.json()).toMatchObject({ ok: false });
  });

  it("validates message move requests before attempting an IMAP connection", async () => {
    const malformed = await app.inject({
      method: "POST",
      url: "/api/messages/missing-message/move",
      payload: { target: "sent" },
    });
    const missing = await app.inject({
      method: "POST",
      url: "/api/messages/missing-message/move",
      payload: { target: "archive" },
    });

    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ ok: false });
    expect(missing.statusCode).toBe(422);
    expect(missing.json()).toEqual({ ok: false, code: "unprocessable", message: "Message not found." });
  });

  it("strictly validates message flag updates before reaching IMAP and accepts the flagged path", async () => {
    const malformedPayloads = [
      {},
      { flagged: "true" },
      { seen: true, unexpected: false },
    ];
    for (const payload of malformedPayloads) {
      const response = await app.inject({ method: "PATCH", url: "/api/messages/missing-message", payload });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ ok: false });
    }

    const missing = await app.inject({
      method: "PATCH",
      url: "/api/messages/missing-message",
      payload: { flagged: true },
    });

    expect(missing.statusCode).toBe(422);
    expect(missing.json()).toEqual({ ok: false, code: "unprocessable", message: "Message not found." });
  });

  it("validates batch message flag updates before touching any message", async () => {
    const malformedPayloads = [
      {},
      { ids: [] },
      { ids: ["a", "a"], patch: { seen: true } },
      { ids: ["a"], patch: {} },
      { ids: ["a"], patch: { seen: true, unexpected: false } },
    ];
    for (const payload of malformedPayloads) {
      const response = await app.inject({ method: "PATCH", url: "/api/messages/batch/flags", payload });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ ok: false });
    }
  });

  it("reports per-message outcomes for batch flag updates", async () => {
    const response = await app.inject({
      method: "PATCH",
      url: "/api/messages/batch/flags",
      payload: { ids: ["missing-message", "also-missing"], patch: { seen: true } },
    });
    expect(response.statusCode).toBe(200);
    // Counts only. The ids that would have changed are unknowable here by
    // definition (nothing existed) and unreadable everywhere else, so they
    // are not part of the contract — see the key-set test below.
    expect(response.json()).toEqual({ ok: true, updated: 0, failed: 2 });
  });

  it("accepts large selections in one batch request so the write slot is taken once", async () => {
    // The renderer sends a whole selection in one request: splitting it
    // client-side reacquired the account write slot per chunk and stalled
    // later user operations behind the remainder of the batch.
    const ids = Array.from({ length: 150 }, (_, index) => `missing-bulk-${index}`);
    const response = await app.inject({
      method: "PATCH",
      url: "/api/messages/batch/flags",
      payload: { ids, patch: { seen: true } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, updated: 0, failed: 150 });
    // The regression the counts-only contract exists for: the response used to
    // echo every id it changed, so a 150-id selection paid for 150 strings and
    // a 5000-id one cost ~200 KB. The payload is flat in the selection size.
    expect(response.body.length).toBe(JSON.stringify({ ok: true, updated: 0, failed: 150 }).length);
  });

  it("refuses a selection past its id cap in one piece", async () => {
    // The renderer splits an explicit selection at exactly this boundary (see
    // SERVER_BATCH_ID_LIMIT in apps/web/src/app/useBatchSelection.ts). One id
    // more is refused outright, so the two numbers have to agree — otherwise a
    // large selection reaches the user as an error they cannot act on.
    const ids = Array.from({ length: 5001 }, (_, index) => `missing-cap-${index}`);
    const over = await app.inject({
      method: "PATCH",
      url: "/api/messages/batch/flags",
      payload: { ids, patch: { seen: true } },
    });
    expect(over.statusCode).toBe(400);
    expect(over.json()).toMatchObject({ ok: false });

    const atCap = await app.inject({
      method: "PATCH",
      url: "/api/messages/batch/flags",
      payload: { ids: ids.slice(0, 5000), patch: { seen: true } },
    });
    expect(atCap.statusCode).toBe(200);
  });

  it("refuses a move selection past the same id cap in one piece", async () => {
    // Both batch endpoints share `batchMessageIdsSchema`, but the two renderer
    // paths split at very different sizes — 5000 for a flags commit (local
    // bookkeeping, so the cap is the only bound) and 100 for a move (a real MOVE
    // per group, each taking the account's write slot). Neither may drift past
    // the server's number, and the endpoint the renderer chunks hardest is not
    // the one that would notice first: a move payload over the cap is refused
    // outright, so the boundary is pinned here too rather than inferred from the
    // flags endpoint.
    const ids = Array.from({ length: 5001 }, (_, index) => `missing-move-cap-${index}`);
    const over = await app.inject({
      method: "POST",
      url: "/api/messages/batch/move",
      payload: { ids, target: "archive" },
    });
    expect(over.statusCode).toBe(400);
    expect(over.json()).toMatchObject({ ok: false });

    const atCap = await app.inject({
      method: "POST",
      url: "/api/messages/batch/move",
      payload: { ids: ids.slice(0, 5000), target: "archive" },
    });
    expect(atCap.statusCode).toBe(200);
  });

  it("validates batch message moves and reports per-message outcomes", async () => {
    const malformed = await app.inject({
      method: "POST",
      url: "/api/messages/batch/move",
      payload: { ids: ["a"], target: "sent" },
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ ok: false });

    const empty = await app.inject({
      method: "POST",
      url: "/api/messages/batch/move",
      payload: { ids: [], target: "archive" },
    });
    expect(empty.statusCode).toBe(400);

    const response = await app.inject({
      method: "POST",
      url: "/api/messages/batch/move",
      payload: { ids: ["missing-message", "also-missing"], target: "trash" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      updated: 0,
      failed: 2,
      failures: [
        { id: "missing-message", message: "Message not found." },
        { id: "also-missing", message: "Message not found." },
      ],
    });
  });

  it("accepts junk and inbox move targets through the route schema", async () => {
    for (const target of ["junk", "inbox"] as const) {
      const response = await app.inject({
        method: "POST",
        url: "/api/messages/batch/move",
        payload: { ids: ["missing-message"], target },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: true, updated: 0, failed: 1 });
    }
  });

  function seedJobAccount(accountId: string, archiveFolder = false) {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(accountId, `${accountId}@example.com`, "custom", "Job provider", "encrypted", "127.0.0.1", 1, 1, "127.0.0.1", 1, 1, "email", "connected", now);
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run(accountId, "INBOX", "INBOX", "\\Inbox", "1");
    if (archiveFolder) {
      db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
        .run(accountId, "Archive", "Archive", "\\Archive", "1");
    }
    const insertMessage = db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    return {
      now,
      insertMessage,
    };
  }

  /** The exact key set `PATCH /api/messages/batch/flags` returns. Counts only. */
  const FLAG_BATCH_KEYS = ["failed", "ok", "updated"];
  /** The exact key set `POST /api/messages/batch/move` returns. Same counts, plus failure detail. */
  const MOVE_BATCH_KEYS = ["failed", "failures", "ok", "updated"];

  it("answers a batch flag update with counts only — never the changed ids", async () => {
    // The same shape rule as batch-jobs' PROGRESS_KEYS: pin the whole key set
    // so a re-added per-id echo fails here instead of quietly costing ~40
    // bytes per selected message on the wire. `BatchMessageOperationResult` in
    // the renderer declares no such field and nothing reads one.
    imapClientForAccount.mockReturnValue(readyMailClient());
    const { now, insertMessage } = seedJobAccount("flag-batch-keys");
    insertMessage.run("key-1", "flag-batch-keys", "INBOX", 71, "Keys", "Demo", "demo@example.com", "[]", now, "k", "k", "", "[]", 0, 10, now);

    const success = await app.inject({
      method: "PATCH",
      url: "/api/messages/batch/flags",
      payload: { ids: ["key-1", "key-missing"], patch: { seen: true } },
    });
    expect(success.statusCode).toBe(200);
    expect(Object.keys(success.json()).sort()).toEqual(FLAG_BATCH_KEYS);
    expect("changedIds" in success.json()).toBe(false);
    // The counts still describe the real outcome: one committed, one refused.
    expect(success.json()).toEqual({ ok: true, updated: 1, failed: 1 });

    // The all-refused path carries the same keys — the id echo was never
    // load-bearing, it was simply present on both branches.
    const refused = await app.inject({
      method: "PATCH",
      url: "/api/messages/batch/flags",
      payload: { ids: ["key-missing-2", "key-missing-3"], patch: { seen: true } },
    });
    expect(refused.statusCode).toBe(200);
    expect(Object.keys(refused.json()).sort()).toEqual(FLAG_BATCH_KEYS);
    expect("changedIds" in refused.json()).toBe(false);
  });

  it("answers a single flag update with its task id, and commits the push it names", async () => {
    imapClientForAccount.mockReturnValue(readyMailClient());
    const { now, insertMessage } = seedJobAccount("flag-single");
    insertMessage.run("flag-single-1", "flag-single", "INBOX", 73, "Single", "Demo", "demo@example.com", "[]", now, "f", "f", "", "[]", 0, 10, now);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/messages/flag-single-1",
      payload: { flagged: true },
    });
    expect(response.statusCode).toBe(200);
    // The whole key set, so bare `ok` surviving untouched is pinned rather than
    // assumed: the task id and its status are *added* beside it, and nothing is
    // renamed or removed (§4.6 "响应体只增不改").
    expect(Object.keys(response.json()).sort()).toEqual(["ok", "status", "taskId"]);
    const { taskId, status } = response.json() as { taskId: string; status: string };
    // `pending` is the task vocabulary, not the renderer's: the route hands out a
    // committed task and the renderer polls by id instead of waiting for the push.
    expect(status).toBe("pending");

    const task = taskRow(db, taskId);
    if (!task) throw new Error(`Expected the task the route named, ${taskId}`);
    expect(task).toMatchObject({ account_id: "flag-single", kind: "flags" });
    // The id the response names is the row that carries the push, and the local
    // target state committed in the same transaction as it.
    const items = db.prepare("SELECT message_id FROM task_items WHERE task_id = ?").all(taskId) as Array<{ message_id: string }>;
    expect(items).toEqual([{ message_id: "flag-single-1" }]);
    const flags = JSON.parse(
      (db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("flag-single-1") as { flags_json: string }).flags_json,
    );
    expect(flags).toEqual(["\\Flagged"]);
  });

  it("commits no task for a flag update that changes nothing, and names none", async () => {
    imapClientForAccount.mockReturnValue(readyMailClient());
    const { now, insertMessage } = seedJobAccount("flag-noop");
    insertMessage.run("flag-noop-1", "flag-noop", "INBOX", 74, "Noop", "Demo", "demo@example.com", "[]", now, "n", "n", "", "[\"\\\\Flagged\"]", 0, 10, now);
    const before = (db.prepare("SELECT COUNT(*) c FROM tasks").get() as { c: number }).c;

    const response = await app.inject({
      method: "PATCH",
      url: "/api/messages/flag-noop-1",
      payload: { flagged: true },
    });
    // Nothing to push, so nothing to name: a task id here would send the renderer
    // to poll a task that does not exist. Bare `ok` is what the legacy answered for
    // "already in that state" and it stays the answer.
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect((db.prepare("SELECT COUNT(*) c FROM tasks").get() as { c: number }).c).toBe(before);
  });

  it("counts a message blocked by a pending move as failed in a batch flag update", async () => {
    // The one numeric change the flags switch makes. The legacy formula subtracted
    // the blocked ids twice (`commitLocalFlags`'s `prepared.length - blocked.length`,
    // named as deleted in `tasks/kinds/flags.ts:272-273`)
    // even though a blocked id never entered `prepared`, so it left them out of
    // `updated` AND `failed` at once -- a selection of two, one of which really did
    // commit, answered `{updated: 0, failed: 0}`. Contract §4.7 B3 records it.
    imapClientForAccount.mockReturnValue(readyMailClient());
    const { now, insertMessage } = seedJobAccount("flag-blocked");
    insertMessage.run("flag-blocked-1", "flag-blocked", "INBOX", 75, "Fine", "Demo", "demo@example.com", "[]", now, "b", "b", "", "[]", 0, 10, now);
    // A move whose outcome the provider has not confirmed: `prepareLocalFlags`
    // refuses to touch the row until the reconciler settles it.
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_move_destination, pending_move_state, pending_move_special_use,
        subject, from_name, from_address, to_json, sent_at, snippet, text_body, html_body,
        flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "flag-blocked-pending", "flag-blocked", "INBOX", 76, "Archive", "intent", "\\Archive",
      "Move not confirmed yet", "Demo", "demo@example.com", "[]", now, "", "", "", "[]", 0, 10, now,
    );

    const response = await app.inject({
      method: "PATCH",
      url: "/api/messages/batch/flags",
      payload: { ids: ["flag-blocked-1", "flag-blocked-pending"], patch: { seen: true } },
    });
    expect(response.statusCode).toBe(200);
    // Both ids are accounted for: one committed, one refused.
    expect(response.json()).toEqual({ ok: true, updated: 1, failed: 1 });
    // The blocked row is untouched locally -- settling it belongs to the reconciler,
    // not to this acceptance -- and so it gets no push task.
    const untouched = JSON.parse(
      (db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("flag-blocked-pending") as { flags_json: string }).flags_json,
    );
    expect(untouched).toEqual([]);
    const items = db
      .prepare("SELECT message_id FROM task_items WHERE message_id IN (?, ?)")
      .all("flag-blocked-1", "flag-blocked-pending") as Array<{ message_id: string }>;
    expect(items).toEqual([{ message_id: "flag-blocked-1" }]);
  });

  it("answers a batch move with counts and failures only — never a moved-id list", async () => {
    // The sibling route. It never echoed a per-id array, so nothing has to
    // change; pinning its key set keeps the two batch contracts from drifting
    // apart and closes the "same bug, other route" search.
    imapClientForAccount.mockReturnValue(readyMailClient());
    const { now, insertMessage } = seedJobAccount("move-batch-keys", true);
    insertMessage.run("move-key-1", "move-batch-keys", "INBOX", 72, "Move", "Demo", "demo@example.com", "[]", now, "m", "m", "", "[]", 0, 10, now);

    const response = await app.inject({
      method: "POST",
      url: "/api/messages/batch/move",
      payload: { ids: ["move-key-1", "move-missing"], target: "archive" },
    });
    expect(response.statusCode).toBe(200);
    expect(Object.keys(response.json()).sort()).toEqual(MOVE_BATCH_KEYS);
    const body = response.json();
    // `failures` is bounded by the refusal count, not the selection: one
    // entry for the one id the server could not move.
    expect(body.failures).toEqual([{ id: "move-missing", message: "Message not found." }]);
    expect(body.updated).toBe(1);
  });

  it("commits batch flags locally and records one durable flags task per account", async () => {
    imapClientForAccount.mockReturnValue(readyMailClient());
    const { now, insertMessage } = seedJobAccount("flag-batch-a");
    const { insertMessage: insertMessageB } = seedJobAccount("flag-batch-b");
    insertMessage.run("flag-a-1", "flag-batch-a", "INBOX", 51, "Batch A", "Demo", "demo@example.com", "[]", now, "a", "a", "", "[]", 0, 10, now);
    insertMessageB.run("flag-b-1", "flag-batch-b", "INBOX", 52, "Batch B", "Demo", "demo@example.com", "[]", now, "b", "b", "", "[]", 0, 10, now);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/messages/batch/flags",
      payload: { ids: ["flag-a-1", "flag-b-1"], patch: { seen: true } },
    });
    expect(response.statusCode).toBe(200);
    // `updated: 2` is what this test is about: the two ids really committed.
    // That it was *these* two ids is proven below by the durable task rows and
    // their items, which name them per account — the response itself no longer
    // echoes ids.
    expect(response.json()).toEqual({ ok: true, updated: 2, failed: 0 });

    // The flags are visible locally immediately, and one durable flags task per
    // account carries the remote delta — a shutdown mid-push is recovered by the
    // scheduler's resume on the next start. The claim is the one the queue
    // version made, read off the task layer instead: the task names the account,
    // its sealed payload names the account's entries, and the push settles it.
    const flagged = JSON.parse(
      (db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("flag-a-1") as { flags_json: string }).flags_json,
    );
    expect(flagged).toEqual(["\\Seen"]);
    for (const _attempt of [0, 0, 0, 0, 0]) {
      const pending = db.prepare("SELECT COUNT(*) c FROM tasks WHERE kind = 'flags' AND status IN ('pending', 'running')").get() as { c: number };
      if (pending.c === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const rows = db
      .prepare("SELECT id, account_id, status FROM tasks WHERE kind = 'flags' ORDER BY account_id")
      .all() as Array<{ id: string; account_id: string; status: string }>;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.status).toBe("completed");
      const task = taskRow(db, row.id);
      if (!task) throw new Error(`Expected task ${row.id} to exist`);
      const payload = openTaskPayload(Buffer.alloc(32, 7), task) as {
        accountId: string;
        entries: Array<{ id: string; mailbox: string; uid: number; add: string[]; remove: string[] }>;
      };
      expect(payload.accountId).toBe(row.account_id);
      expect(payload.entries.length).toBe(1);
      expect(payload.entries[0]?.add).toEqual(["\\Seen"]);
      expect(payload.entries[0]?.remove).toEqual([]);
    }
    // The items are the per-message record the response deliberately does not
    // echo: one row per committed message, joining it to the task that pushes it.
    const items = db.prepare("SELECT message_id FROM task_items ORDER BY message_id").all() as Array<{ message_id: string }>;
    expect(items.map((item) => item.message_id)).toEqual(["flag-a-1", "flag-b-1"]);
  });

  it("commits batch flags locally even when the provider is unreachable, deferring the push", async () => {
    // Local-first contract: the response is the local commit (milliseconds, no
    // provider round-trip). A dead provider shows up as a retrying flags task
    // with the per-message marker set — never as a failed user action.
    imapClientForAccount.mockReturnValue(undefined as never);
    const { now, insertMessage } = seedJobAccount("flag-batch-dead");
    insertMessage.run("flag-dead-1", "flag-batch-dead", "INBOX", 61, "Stuck", "Demo", "demo@example.com", "[]", now, "s", "s", "", "[]", 0, 10, now);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/messages/batch/flags",
      payload: { ids: ["flag-dead-1"], patch: { seen: true } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, updated: 1, failed: 0 });
    const local = JSON.parse(
      (db.prepare("SELECT flags_json, pending_flags_push FROM messages WHERE id = ?").get("flag-dead-1") as { flags_json: string; pending_flags_push: number }).flags_json,
    );
    expect(local).toEqual(["\\Seen"]);
    const marker = db.prepare("SELECT pending_flags_push FROM messages WHERE id = ?").get("flag-dead-1") as { pending_flags_push: number };
    expect(marker.pending_flags_push).toBe(1);
    const queued = db.prepare("SELECT COUNT(*) c FROM tasks WHERE kind = 'flags' AND status IN ('pending','running')").get() as { c: number };
    expect(queued.c).toBeGreaterThanOrEqual(1);
  });

  it("clears the push marker once the background flags-push lands", async () => {
    imapClientForAccount.mockReturnValue(readyMailClient());
    const { now, insertMessage } = seedJobAccount("flag-push-ok");
    insertMessage.run("flag-push-1", "flag-push-ok", "INBOX", 62, "Push", "Demo", "demo@example.com", "[]", now, "s", "s", "", "[]", 0, 10, now);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/messages/batch/flags",
      payload: { ids: ["flag-push-1"], patch: { seen: true } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, updated: 1, failed: 0 });
    // The background chain runs on the next macrotask; poll briefly.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const row = db.prepare("SELECT pending_flags_push FROM messages WHERE id = ?").get("flag-push-1") as { pending_flags_push: number };
      if (row.pending_flags_push === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const marker = db.prepare("SELECT pending_flags_push, flags_json FROM messages WHERE id = ?").get("flag-push-1") as { pending_flags_push: number; flags_json: string };
    expect(marker.pending_flags_push).toBe(0);
    expect(JSON.parse(marker.flags_json)).toEqual(["\\Seen"]);
  });

  it("re-resolves a queued push to the message's current position", async () => {
    const recorder = recordingMailClient();
    imapClientForAccount.mockReturnValue(recorder.client);
    const { now, insertMessage } = seedJobAccount("flag-reposition");
    insertMessage.run("flag-reposition-1", "flag-reposition", "INBOX", 81, "Reposition", "Demo", "demo@example.com", "[]", now, "s", "s", "", "[]", 0, 10, now);

    // The delta is staged where the message sat, then a foreground move lands
    // before the push runs: the local row now points into the destination with
    // its new UID. STOREing at the staged position would target whatever
    // inherited UID 81 in INBOX, or nothing at all — either way the flags the
    // user set would not follow the message.
    const payload = { accountId: "flag-reposition", entries: [{ id: "flag-reposition-1", mailbox: "INBOX", uid: 81, add: ["\\Seen"], remove: [] }] };
    db.prepare("UPDATE messages SET mailbox = 'Trash', uid = 181 WHERE id = ?").run("flag-reposition-1");
    await pushFlagsRemote({ db, masterKey: Buffer.alloc(32, 7) }, payload);

    expect(recorder.stores).toEqual([{ mailbox: "Trash", uids: [181], add: ["\\Seen"] }]);
  });

  it("drops a queued push whose message is no longer in the cache", async () => {
    const recorder = recordingMailClient();
    imapClientForAccount.mockReturnValue(recorder.client);
    seedJobAccount("flag-vanished");

    // No message row to re-resolve: there is nothing to push, and the staged
    // UID may well belong to a different message by now. No STORE may be
    // issued at all.
    await pushFlagsRemote({ db, masterKey: Buffer.alloc(32, 7) }, {
      accountId: "flag-vanished",
      entries: [{ id: "flag-vanished-1", mailbox: "INBOX", uid: 9, add: ["\\Seen"], remove: [] }],
    });

    expect(recorder.stores).toEqual([]);
    expect(recorder.client.getMailboxLock).not.toHaveBeenCalled();
  });

  async function waitForJob(jobId: string, tries = 120) {
    for (let attempt = 0; attempt < tries; attempt += 1) {
      const response = await app.inject({ method: "GET", url: `/api/batch-jobs/${jobId}` });
      expect(response.statusCode).toBe(200);
      const job = response.json().job;
      if (job.status !== "running") return job;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`batch job ${jobId} did not finish`);
  }

  it("resolves a predicate flag job server-side with real outcome counts", async () => {
    imapClientForAccount.mockReturnValue(readyMailClient());
    const { now, insertMessage } = seedJobAccount("job-flags");
    insertMessage.run("job-inbox-1", "job-flags", "INBOX", 11, "Unread one", "Demo", "demo@example.com", "[]", now, "u1", "u1", "", "[]", 0, 10, now);
    insertMessage.run("job-inbox-2", "job-flags", "INBOX", 12, "Unread two", "Demo", "demo@example.com", "[]", now, "u2", "u2", "", "[]", 0, 10, now);
    insertMessage.run("job-read", "job-flags", "INBOX", 13, "Already read", "Demo", "demo@example.com", "[]", now, "r", "r", "", '["\\\\Seen"]', 0, 10, now);
    indexMessageFts(db, "job-inbox-1", { subject: "Unread one", fromName: "Demo", fromAddress: "demo@example.com", textBody: "u1" });
    indexMessageFts(db, "job-inbox-2", { subject: "Unread two", fromName: "Demo", fromAddress: "demo@example.com", textBody: "u2" });

    const created = await app.inject({
      method: "POST",
      url: "/api/batch-jobs",
      payload: { kind: "flags", patch: { seen: true }, query: { accountId: "job-flags", unread: true, q: "Unread" } },
    });
    expect(created.statusCode).toBe(200);
    const { jobId } = created.json();

    const job = await waitForJob(jobId);
    // The predicate is resolved server-side to exactly the two unread
    // messages, the remote STORE succeeds, and both are persisted + reported.
    // This literal IS the progress contract: the ids the job changed are
    // deliberately absent, because the renderer re-reads this response every
    // 600ms for as long as the job runs (1.3 MB per poll at 30k messages).
    expect(job).toEqual({
      id: jobId,
      kind: "flags",
      status: "completed",
      total: 2,
      done: 2,
      updated: 2,
      failed: 0,
      createdAt: expect.any(Number),
      undoWindowMs: expect.any(Number),
    });
    const inboxFlagged = (db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("job-inbox-1") as { flags_json: string }).flags_json;
    expect(JSON.parse(inboxFlagged)).toContain("\\Seen");
    const untouched = (db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("job-read") as { flags_json: string }).flags_json;
    expect(JSON.parse(untouched)).toEqual(["\\Seen"]);
  });

  it("keeps the local target when the provider is unreachable, and reports the push rather than the commit", async () => {
    imapClientForAccount.mockReturnValue(undefined as never);
    const { now, insertMessage } = seedJobAccount("job-dead");
    insertMessage.run("job-dead-1", "job-dead", "INBOX", 21, "Stuck", "Demo", "demo@example.com", "[]", now, "s", "s", "", "[]", 0, 10, now);
    insertMessage.run("job-dead-2", "job-dead", "INBOX", 22, "Stuck too", "Demo", "demo@example.com", "[]", now, "s2", "s2", "", "[]", 0, 10, now);

    const created = await app.inject({
      method: "POST",
      url: "/api/batch-jobs",
      payload: { kind: "flags", patch: { seen: true }, query: { accountId: "job-dead" } },
    });
    // The acceptance's answer is the local commit: both messages were resolved
    // and both targets are now in force, provider or no provider.
    expect(created.json()).toMatchObject({ ok: true, updated: 2, failed: 0 });
    const { jobId } = created.json();

    // Local-first: the acceptance commit is the user's target state, so the
    // cache keeps the choice while the background push retries against the dead
    // provider. The push rows retry with real backoff (~90s to exhaustion), so
    // the terminal settlement is covered deterministically in batch-jobs.test.ts;
    // here the unreachable-provider contract is observable immediately.
    //
    // The job's own numbers are the *push's*, not the commit's, and they
    // therefore read zero here: a task's ledger counts what its runner delivered
    // (`reportTaskProgress`), and the settlement closes the books on the row's own
    // arithmetic (`owed = total - updated - failed`), so seeding it with the
    // locally-committed count would double it. Only the two numbers below -- the
    // committed target and the markers that still owe a push -- describe what the
    // user asked for. The acceptance's own count is the create response above
    // (contract §9 D17).
    const accepted = await app.inject({ method: "GET", url: `/api/batch-jobs/${jobId}` });
    expect(accepted.json().job).toMatchObject({ status: "running", total: 2, done: 0, updated: 0, failed: 0 });
    const local = (db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("job-dead-1") as { flags_json: string }).flags_json;
    expect(JSON.parse(local)).toContain("\\Seen");
    const marked = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE pending_flags_push = 1").get() as { n: number };
    expect(marked.n).toBe(2);
  });

  it("rejects malformed job payloads and unknown job ids", async () => {
    for (const payload of [
      { kind: "flags", patch: { seen: true }, query: { accountId: "x", unknown: true } },
      { kind: "move", target: "sent", query: {} },
      { kind: "flags", patch: {}, query: {} },
      { kind: "nope", query: {} },
    ]) {
      const response = await app.inject({ method: "POST", url: "/api/batch-jobs", payload });
      expect(response.statusCode).toBe(400);
    }
    const missing = await app.inject({ method: "GET", url: "/api/batch-jobs/does-not-exist" });
    expect(missing.statusCode).toBe(404);
  });

  it("supports exactly one undo per job and refuses double undo", async () => {
    imapClientForAccount.mockReturnValue(readyMailClient());
    const { now, insertMessage } = seedJobAccount("job-undo");
    insertMessage.run("job-undo-1", "job-undo", "INBOX", 31, "Unread", "Demo", "demo@example.com", "[]", now, "u", "u", "", "[]", 0, 10, now);

    const created = await app.inject({
      method: "POST",
      url: "/api/batch-jobs",
      payload: { kind: "flags", patch: { seen: true }, query: { accountId: "job-undo" } },
    });
    const { jobId } = created.json();
    await waitForJob(jobId);

    const firstUndo = await app.inject({ method: "POST", url: `/api/batch-jobs/${jobId}/undo`, payload: {} });
    expect(firstUndo.statusCode).toBe(200);
    expect(firstUndo.json()).toMatchObject({ ok: true });
    // The reverse is committed as one task per account -- a flags parent's
    // inverse is a flags task, a move parent's is an undo task -- so the answer
    // is a list of ids rather than the single `jobId` the legacy minted for its
    // own reverse job. One account here, so one id; the renderer follows them all
    // (contract §4.7 A ⑨).
    const undoTaskIds = firstUndo.json().taskIds as string[];
    const undoTaskId = undoTaskIds[0];
    // Guarding rather than asserting: an empty list would otherwise poll
    // `/api/tasks/undefined` and fail as a 404 instead of naming the real fault.
    if (typeof undoTaskId !== "string") throw new Error(`Expected an undo task id, got ${JSON.stringify(firstUndo.json())}`);
    // A lone task is its own job as far as the poll is concerned: `jobSnapshot`
    // falls back to the task row when the id names no job root.
    await waitForJob(undoTaskId);
    const reverted = (db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("job-undo-1") as { flags_json: string }).flags_json;
    expect(JSON.parse(reverted)).toEqual([]);

    const secondUndo = await app.inject({ method: "POST", url: `/api/batch-jobs/${jobId}/undo`, payload: {} });
    expect(secondUndo.statusCode).toBe(409);
    expect(secondUndo.json()).toMatchObject({ ok: false, reason: "already_undone" });
  });

  it("moves every message matching a view predicate behind one job", async () => {
    const mailClient = readyMailClient();
    mailClient.messageMove.mockImplementation(async () => ({ uidMap: new Map([[41, 101]]), uidValidity: 1n }));
    imapClientForAccount.mockReturnValue(mailClient);
    const { now, insertMessage } = seedJobAccount("job-move", true);
    insertMessage.run("job-move-1", "job-move", "INBOX", 41, "Move me", "Demo", "demo@example.com", "[]", now, "m", "m", "", "[]", 0, 10, now);

    const created = await app.inject({
      method: "POST",
      url: "/api/batch-jobs",
      payload: { kind: "move", target: "archive", query: { accountId: "job-move", unread: true } },
    });
    expect(created.statusCode).toBe(200);
    const { jobId } = created.json();

    const job = await waitForJob(jobId);
    // The predicate is resolved server-side and the UIDPLUS-confirmed move is
    // persisted locally and counted as updated. A move job's undo scope is its
    // origin mailboxes, which the server holds internally — a move snapshot
    // never carried a changed-id list in the first place.
    expect(job).toEqual({
      id: jobId,
      kind: "move",
      status: "completed",
      total: 1,
      done: 1,
      updated: 1,
      failed: 0,
      createdAt: expect.any(Number),
      undoWindowMs: expect.any(Number),
    });
    const moved = db.prepare("SELECT mailbox, uid FROM messages WHERE id = ?").get("job-move-1") as { mailbox: string; uid: number };
    expect(moved).toEqual({ mailbox: "Archive", uid: 101 });
  });

  it("limits a cross-page predicate move to the visible local view", async () => {
    const matchingCount = 101;
    const mailClient = readyMailClient();
    mailClient.messageMove.mockImplementation(async () => ({
      uidMap: new Map(Array.from({ length: matchingCount }, (_, index) => [index + 1, index + 1001] as const)),
      uidValidity: 1n,
    }));
    imapClientForAccount.mockReturnValue(mailClient);
    const { now, insertMessage } = seedJobAccount("job-move-visible", true);
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("job-move-visible", "Trash", "Trash", "\\Trash", "1");
    for (let index = 1; index <= matchingCount; index += 1) {
      insertMessage.run(`visible-${index}`, "job-move-visible", "INBOX", index, "Visible unread attachment", "Demo", "demo@example.com", "[]", now, "m", "m", "", "[]", 1, 10, now);
    }
    // The server-confirmed flags are unread, but the local target is read while
    // its earlier push is pending. The inbox list hides this row, so a view-wide
    // move must not silently add it to the matches across both pages.
    insertMessage.run("pending-read", "job-move-visible", "INBOX", matchingCount + 1, "Pending read attachment", "Demo", "demo@example.com", "[]", now, "m", "m", "", '["\\\\Seen"]', 1, 10, now);
    db.prepare("UPDATE messages SET pending_flags_push = 1, pending_flags_base_json = '[]' WHERE id = ?").run("pending-read");
    insertMessage.run("no-attachment", "job-move-visible", "INBOX", matchingCount + 2, "Unread without attachment", "Demo", "demo@example.com", "[]", now, "m", "m", "", "[]", 0, 10, now);

    const visible = await app.inject({
      method: "GET",
      url: "/api/messages?accountId=job-move-visible&unread=1&attachmentsOnly=1&pageSize=100",
    });
    expect(visible.statusCode).toBe(200);
    expect(visible.json()).toMatchObject({ total: matchingCount, pageSize: 100, nextCursor: expect.any(String) });
    expect(visible.json().items).toHaveLength(100);

    const created = await app.inject({
      method: "POST",
      url: "/api/batch-jobs",
      payload: { kind: "move", target: "trash", query: { accountId: "job-move-visible", unread: true, attachmentsOnly: true } },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ ok: true, updated: matchingCount, failed: 0 });
    const job = await waitForJob(created.json().jobId);
    expect(job.total).toBe(matchingCount);
    expect(job.updated).toBe(matchingCount);

    expect((db.prepare("SELECT mailbox FROM messages WHERE id = ?").get("pending-read") as { mailbox: string }).mailbox).toBe("INBOX");
    expect((db.prepare("SELECT mailbox FROM messages WHERE id = ?").get("no-attachment") as { mailbox: string }).mailbox).toBe("INBOX");
    const moved = db.prepare("SELECT COUNT(*) AS count FROM messages WHERE account_id = ? AND mailbox = 'Trash'").get("job-move-visible") as { count: number };
    expect(moved.count).toBe(matchingCount);
  });

  it.each([
    ["Junk", "\\Junk"],
    ["Courrier indésirable", "\\Spam"],
    ["[Gmail]/Spam", null],
  ])("moves a predicate selection to the junk folder %s behind one job", async (path, specialUse) => {
    const mailClient = readyMailClient();
    mailClient.messageMove.mockImplementation(async () => ({ uidMap: new Map([[41, 101]]), uidValidity: 1n }));
    imapClientForAccount.mockReturnValue(mailClient);
    const { now, insertMessage } = seedJobAccount("job-move-junk");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("job-move-junk", path, path, specialUse, "1");
    insertMessage.run("job-junk-1", "job-move-junk", "INBOX", 41, "Spam", "Demo", "demo@example.com", "[]", now, "s", "s", "", "[]", 0, 10, now);

    const created = await app.inject({
      method: "POST",
      url: "/api/batch-jobs",
      payload: { kind: "move", target: "junk", query: { accountId: "job-move-junk", unread: true } },
    });
    expect(created.statusCode).toBe(200);

    const job = await waitForJob(created.json().jobId);
    expect(job).toMatchObject({ kind: "move", status: "completed", total: 1, done: 1, updated: 1, failed: 0 });
    const moved = db.prepare("SELECT mailbox, uid FROM messages WHERE id = ?").get("job-junk-1") as { mailbox: string; uid: number };
    expect(moved).toEqual({ mailbox: path, uid: 101 });
  });

  it("updates, exposes and clears an account display name", async () => {
    db.prepare(`
      INSERT INTO accounts (id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("account-name", "name@example.com", "custom", "Custom", "encrypted",
      "imap.example.com", 993, 1, "smtp.example.com", 465, 1, new Date().toISOString());
    for (const [input, expected] of [["  学校邮箱  ", "学校邮箱"], ["   ", null], ["Work", "Work"], [null, null]] as const) {
      const updated = await app.inject({ method: "PATCH", url: "/api/accounts/account-name/display-name", payload: { displayName: input } });
      expect(updated.statusCode).toBe(200);
      const accounts = await app.inject({ method: "GET", url: "/api/accounts" });
      expect(accounts.json().find((account: { id: string }) => account.id === "account-name"))
        .toMatchObject({ email: "name@example.com", displayName: expected });
    }
  });

  it("rejects invalid account display names and missing accounts", async () => {
    for (const payload of [{ displayName: "x".repeat(65) }, { displayName: 123 }, { displayName: "ok", unexpected: true }, {}]) {
      const invalid = await app.inject({ method: "PATCH", url: "/api/accounts/missing/display-name", payload });
      expect(invalid.statusCode).toBe(400);
    }
    const missing = await app.inject({ method: "PATCH", url: "/api/accounts/missing/display-name", payload: { displayName: "Work" } });
    expect(missing.statusCode).toBe(404);
  });

  it("updates and exposes an account signature", async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("account-signature", "signature@example.com", "custom", "Signature provider", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", now);

    const updated = await app.inject({
      method: "PATCH",
      url: "/api/accounts/account-signature/signature",
      payload: { signature: "——\n测试签名" },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({ ok: true });

    const accounts = await app.inject({ method: "GET", url: "/api/accounts" });
    const target = accounts.json().find((account: { id: string }) => account.id === "account-signature");
    expect(target).toMatchObject({ email: "signature@example.com", signature: "——\n测试签名" });
  });

  it("rejects oversized or malformed account signature updates and missing accounts", async () => {
    const tooLong = await app.inject({
      method: "PATCH",
      url: "/api/accounts/account-signature/signature",
      payload: { signature: "x".repeat(2001) },
    });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json()).toMatchObject({ ok: false });

    const extraField = await app.inject({
      method: "PATCH",
      url: "/api/accounts/account-signature/signature",
      payload: { signature: "ok", unexpected: true },
    });
    expect(extraField.statusCode).toBe(400);

    const missing = await app.inject({
      method: "PATCH",
      url: "/api/accounts/does-not-exist/signature",
      payload: { signature: "ok" },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("keeps the unified inbox scoped to inbox folders while exposing explicit folders", async () => {
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("account-1", "demo@example.com", "custom", "Demo", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", new Date().toISOString());
    db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)")
      .run("account-1", "INBOX", "Inbox", "\\Inbox");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)")
      .run("account-1", "Sent", "Sent", "\\Sent");
    const insertMessage = db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertMessage.run("message-inbox", "account-1", "INBOX", 1, "Inbox message", "Demo", "demo@example.com", "[]", new Date().toISOString(), "inbox", "inbox", "", "[]", 0, 10, new Date().toISOString());
    insertMessage.run("message-seen-inbox", "account-1", "INBOX", 2, "Seen inbox message", "Demo", "demo@example.com", "[]", new Date().toISOString(), "seen inbox", "seen inbox", "", '["\\\\Seen"]', 0, 10, new Date().toISOString());
    insertMessage.run("message-sent", "account-1", "Sent", 1, "Sent message", "Demo", "demo@example.com", "[]", new Date().toISOString(), "sent", "sent", "", '["\\\\Seen"]', 0, 10, new Date().toISOString());
    insertMessage.run("message-starred-sent", "account-1", "Sent", 2, "Starred sent message", "Demo", "demo@example.com", "[]", new Date().toISOString(), "starred", "starred", "", '["\\\\Seen", "\\\\Flagged"]', 0, 10, new Date().toISOString());
    db.prepare("UPDATE messages SET cc_json = ?, message_id = ?, in_reply_to = ?, references_json = ? WHERE id = ?").run(
      JSON.stringify([{ name: "Copy", address: "copy@example.com" }]),
      "<message@example.com>",
      "<parent@example.com>",
      JSON.stringify(["<root@example.com>", "<parent@example.com>"]),
      "message-inbox",
    );
    // These rows are written after buildApp (whose one-time FTS migration
    // already ran), so mirror the sync write path into the search index.
    const ftsRows: Array<[string, string, string, string, string]> = [
      ["message-inbox", "Inbox message", "Demo", "demo@example.com", "inbox"],
      ["message-seen-inbox", "Seen inbox message", "Demo", "demo@example.com", "seen inbox"],
      ["message-sent", "Sent message", "Demo", "demo@example.com", "sent"],
      ["message-starred-sent", "Starred sent message", "Demo", "demo@example.com", "starred"],
    ];
    for (const [id, subject, fromName, fromAddress, textBody] of ftsRows) {
      indexMessageFts(db, id, { subject, fromName, fromAddress, textBody });
    }

    const inbox = await app.inject({ method: "GET", url: "/api/messages?accountId=account-1" });
    expect(inbox.statusCode).toBe(200);
    expect(inbox.json().items).toHaveLength(2);
    expect(inbox.json().items.every((message: { mailbox: string }) => message.mailbox === "INBOX")).toBe(true);
    expect(inbox.json().items.find((message: { id: string }) => message.id === "message-inbox")).toMatchObject({
      cc: [{ name: "Copy", address: "copy@example.com" }],
      messageId: "<message@example.com>",
      inReplyTo: "<parent@example.com>",
      references: ["<root@example.com>", "<parent@example.com>"],
    });

    const unread = await app.inject({ method: "GET", url: "/api/messages?accountId=account-1&unread=1" });
    expect(unread.statusCode).toBe(200);
    expect(unread.json()).toMatchObject({ total: 1 });
    expect(unread.json().items[0]).toMatchObject({ id: "message-inbox", seen: false });

    const sent = await app.inject({ method: "GET", url: "/api/messages?accountId=account-1&folder=Sent" });
    expect(sent.statusCode).toBe(200);
    expect(sent.json().items).toHaveLength(2);
    expect(sent.json().items.every((message: { mailbox: string }) => message.mailbox === "Sent")).toBe(true);

    const starred = await app.inject({ method: "GET", url: "/api/messages?accountId=account-1&starred=1" });
    expect(starred.statusCode).toBe(200);
    expect(starred.json()).toMatchObject({ total: 1 });
    expect(starred.json().items[0]).toMatchObject({ id: "message-starred-sent", flagged: true, mailbox: "Sent" });

    const search = await app.inject({ method: "GET", url: "/api/messages?accountId=account-1&q=Inbox" });
    expect(search.statusCode).toBe(200);
    // Two matching rows and the default page size of 40: the whole result set
    // fit, so this is the last page and says so.
    expect(search.json()).toMatchObject({ total: 2, pageSize: 40, nextCursor: null });

    const stats = await app.inject({ method: "GET", url: "/api/stats" });
    expect(stats.json()).toMatchObject({ accounts: 1, messages: 2, unread: 1 });
  });

  it("keeps the body off the list page and serves it from the message endpoint", async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("account-1", "demo@example.com", "custom", "Demo", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", now);
    db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)")
      .run("account-1", "INBOX", "Inbox", "\\Inbox");
    const textBody = `head-${"b".repeat(LIST_TEXT_PREVIEW_CHARS * 2)}-tail`;
    const htmlBody = `<p>head</p><img src="cid:logo@mail">`;
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-1", "account-1", "INBOX", 1, "Body carrier", "Demo", "demo@example.com", "[]", now, "snippet", textBody, htmlBody, "[]", 0, textBody.length, now);
    // A message with inline-image metadata must not smuggle its html part out
    // through the list either.
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments,
        attachments_json, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-2", "account-1", "INBOX", 2, "Inline image", "Demo", "demo@example.com", "[]", now, "snippet", "text", htmlBody, "[]", 1, 12,
      JSON.stringify([{ partId: "1.1", filename: "logo.png", contentType: "image/png", size: 12, related: true, disposition: "inline", contentId: "logo@mail" }]), now);

    const list = await app.inject({ method: "GET", url: "/api/messages?accountId=account-1" });
    expect(list.statusCode).toBe(200);
    const items = list.json().items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    for (const item of items) {
      // The key is absent, not empty: "this row has no body" has to stay
      // distinguishable from "this message's body is empty".
      expect("htmlBody" in item).toBe(false);
      expect(typeof item.snippet).toBe("string");
      expect(item.subject).toBeTruthy();
    }
    const carried = items.find((item) => item.id === "message-1")!;
    expect(carried.textBody).toBe(textBody.slice(0, LIST_TEXT_PREVIEW_CHARS));
    expect(carried.textBody).not.toContain("tail");

    const detail = await app.inject({ method: "GET", url: "/api/messages/message-1" });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ textBody, htmlBody });

    // A row stored before the ingest cap existed is bounded on the wire too:
    // the reader is a single user click, but a 200MB string still freezes it.
    const legacyHtml = `<p>${"i".repeat(MAX_STORED_HTML_BODY_BYTES + 2048)}</p>`;
    db.prepare("UPDATE messages SET html_body = ? WHERE id = 'message-2'").run(legacyHtml);
    const bounded = await app.inject({ method: "GET", url: "/api/messages/message-2" });
    const boundedHtml = bounded.json().htmlBody as string;
    expect(boundedHtml.endsWith(`<p>${TRUNCATED_BODY_NOTICE}</p>`)).toBe(true);
    expect(boundedHtml.length).toBeLessThan(legacyHtml.length);
    // The stored row is what EML export and the search index still read.
    const stored = db.prepare("SELECT html_body FROM messages WHERE id = 'message-2'").get() as { html_body: string };
    expect(stored.html_body).toBe(legacyHtml);
  });

  it("lists messages with attachments across every folder and account", async () => {
    const now = new Date().toISOString();
    const insertAccount = db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertAccount.run("account-1", "demo@example.com", "custom", "Demo", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", now);
    insertAccount.run("account-2", "two@example.com", "custom", "Demo", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", now);
    db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)")
      .run("account-1", "INBOX", "Inbox", "\\Inbox");
    const insertMessage = db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertMessage.run("attach-inbox", "account-1", "INBOX", 1, "Pdf attached", "Demo", "demo@example.com", "[]", now, "attach", "attach", "", "[]", 1, 10, now);
    insertMessage.run("attach-archive", "account-1", "Archive", 2, "Tarball attached", "Demo", "demo@example.com", "[]", now, "attach", "attach", "", "[]", 1, 10, now);
    insertMessage.run("attach-other", "account-2", "INBOX", 1, "Sheet attached", "Demo", "two@example.com", "[]", now, "attach", "attach", "", "[]", 1, 10, now);
    insertMessage.run("plain-inbox", "account-1", "INBOX", 3, "No attachment", "Demo", "demo@example.com", "[]", now, "plain", "plain", "", "[]", 0, 10, now);
    indexMessageFts(db, "attach-archive", { subject: "Tarball attached", fromName: "Demo", fromAddress: "demo@example.com", textBody: "attach" });

    // The view replaces the unified-inbox fallback: no accountId bound means
    // every account, and no folder means every folder.
    const all = await app.inject({ method: "GET", url: "/api/messages?hasAttachments=1" });
    expect(all.statusCode).toBe(200);
    expect(all.json().total).toBe(3);
    expect(new Set(all.json().items.map((message: { id: string }) => message.id)))
      .toEqual(new Set(["attach-inbox", "attach-archive", "attach-other"]));

    const scoped = await app.inject({ method: "GET", url: "/api/messages?accountId=account-1&hasAttachments=1" });
    expect(scoped.json()).toMatchObject({ total: 2 });
    expect(new Set(scoped.json().items.map((message: { id: string }) => message.id)))
      .toEqual(new Set(["attach-inbox", "attach-archive"]));

    const folderScoped = await app.inject({ method: "GET", url: "/api/messages?accountId=account-1&folder=Archive&hasAttachments=1" });
    expect(folderScoped.json()).toMatchObject({ total: 1 });
    expect(folderScoped.json().items[0]).toMatchObject({ id: "attach-archive", hasAttachments: true });

    // The view composes with the FTS search join like any other filter.
    const searched = await app.inject({ method: "GET", url: "/api/messages?hasAttachments=1&q=Tarball" });
    expect(searched.json()).toMatchObject({ total: 1 });
    expect(searched.json().items[0].id).toBe("attach-archive");
  });

  it("lists direct Archive mail and only confirmed Gmail All Mail archives", async () => {
    const now = new Date().toISOString();
    const insertAccount = db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertAccount.run("account-archive", "archive@example.com", "custom", "Archive provider", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", now);
    insertAccount.run("account-gmail", "gmail@example.com", "gmail", "Gmail", "encrypted", "imap.gmail.com", 993, 1, "smtp.gmail.com", 465, 1, "email", "connected", now);
    const insertFolder = db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)");
    insertFolder.run("account-archive", "Archive", "Archive", "\\Archive");
    insertFolder.run("account-archive", "All Mail", "All Mail", "\\All");
    insertFolder.run("account-gmail", "INBOX", "Inbox", "\\Inbox");
    insertFolder.run("account-gmail", "[Gmail]/All Mail", "All Mail", "\\All");
    const insertMessage = db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, all_mail_archived, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertMessage.run("direct-archive", "account-archive", "Archive", 1, 0, "Stored in Archive", "Archive", "archive@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now);
    insertMessage.run("archive-account-all", "account-archive", "All Mail", 2, 1, "All Mail duplicate", "Archive", "archive@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now);
    insertMessage.run("gmail-archived", "account-gmail", "[Gmail]/All Mail", 10, 1, "Archived Gmail mail", "Gmail", "gmail@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now);
    insertMessage.run("gmail-all-inbox", "account-gmail", "[Gmail]/All Mail", 11, 0, "Inbox Gmail mail", "Gmail", "gmail@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now);
    insertMessage.run("gmail-all-unknown", "account-gmail", "[Gmail]/All Mail", 12, null, "Unknown Gmail mail", "Gmail", "gmail@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now);
    insertMessage.run("gmail-inbox", "account-gmail", "INBOX", 13, null, "Current inbox mail", "Gmail", "gmail@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now);

    const archived = await app.inject({ method: "GET", url: "/api/messages?archived=1" });

    expect(archived.statusCode).toBe(200);
    expect(archived.json().items.map((message: { id: string }) => message.id).sort())
      .toEqual(["direct-archive", "gmail-archived"]);
    expect(archived.json().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "direct-archive", archived: false }),
      expect.objectContaining({ id: "gmail-archived", archived: true }),
    ]));

    const allMail = await app.inject({
      method: "GET",
      url: "/api/messages?accountId=account-gmail&folder=%5BGmail%5D%2FAll%20Mail",
    });
    expect(allMail.statusCode).toBe(200);
    expect(allMail.json().items
      .map((message: { id: string; archived: boolean }) => ({ id: message.id, archived: message.archived }))
      .sort((left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id)))
      .toEqual([
        { id: "gmail-all-inbox", archived: false },
        { id: "gmail-all-unknown", archived: false },
        { id: "gmail-archived", archived: true },
      ]);
  });

  it("lists a pending move in its effective destination without leaving it in the inbox", async () => {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("pending-account", "pending@example.com", "custom", "Pending", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", now);
    const insertFolder = db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)");
    insertFolder.run("pending-account", "INBOX", "Inbox", "\\Inbox");
    insertFolder.run("pending-account", "Archive", "Archive", "\\Archive");
    insertFolder.run("pending-account", "Trash", "Trash", "\\Trash");
    const insertMessage = db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_move_destination, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertMessage.run("pending-archive", "pending-account", "INBOX", -1, "Archive", "Archive after confirmation", "Demo", "demo@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now);
    insertMessage.run("pending-trash", "pending-account", "INBOX", -2, "Trash", "Trash after confirmation", "Demo", "demo@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now);
    insertMessage.run("remaining-inbox", "pending-account", "INBOX", 3, null, "Still in inbox", "Demo", "demo@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_move_destination, pending_move_special_use,
        subject, from_name, from_address, to_json, sent_at, snippet, text_body, html_body,
        flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "pending-unlisted-archive", "pending-account", "INBOX", -4, "Archive/2026", "\\Archive",
      "Archive while folder list refreshes", "Demo", "demo@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_move_destination, pending_move_state, pending_move_special_use,
        subject, from_name, from_address, to_json, sent_at, snippet, text_body, html_body,
        flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "pending-intent", "pending-account", "INBOX", 2, "Archive", "intent", "\\Archive",
      "Archive request still being confirmed", "Demo", "demo@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_move_destination, pending_move_state, pending_move_special_use,
        subject, from_name, from_address, to_json, sent_at, snippet, text_body, html_body,
        flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "unverified-archive", "pending-account", "INBOX", -5, "Archive", "confirmed", "\\Archive",
      "Archive retained without a stable remote identifier", "Demo", "demo@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );

    const inbox = await app.inject({ method: "GET", url: "/api/messages?accountId=pending-account" });
    const sourceFolder = await app.inject({ method: "GET", url: "/api/messages?accountId=pending-account&folder=INBOX" });
    const archive = await app.inject({ method: "GET", url: "/api/messages?accountId=pending-account&folder=Archive" });
    const trash = await app.inject({ method: "GET", url: "/api/messages?accountId=pending-account&folder=Trash" });
    const archived = await app.inject({ method: "GET", url: "/api/messages?accountId=pending-account&archived=1" });
    const detail = await app.inject({ method: "GET", url: "/api/messages/pending-archive" });
    const intentDetail = await app.inject({ method: "GET", url: "/api/messages/pending-intent" });

    expect(inbox.json().items.map((message: { id: string }) => message.id).sort()).toEqual(["pending-intent", "remaining-inbox"]);
    expect(sourceFolder.json().items.map((message: { id: string }) => message.id).sort()).toEqual(["pending-intent", "remaining-inbox"]);
    expect(archive.json()).toMatchObject({
      total: 2,
      items: expect.arrayContaining([
        expect.objectContaining({ id: "pending-archive", mailbox: "Archive", movePending: true }),
        expect.objectContaining({ id: "unverified-archive", mailbox: "Archive", movePending: false, moveLocationUnverified: true }),
      ]),
    });
    expect(trash.json()).toMatchObject({
      total: 1,
      items: [expect.objectContaining({ id: "pending-trash", mailbox: "Trash", movePending: true })],
    });
    expect(archived.json()).toMatchObject({
      total: 3,
      items: expect.arrayContaining([
        expect.objectContaining({ id: "pending-archive", mailbox: "Archive", movePending: true }),
        expect.objectContaining({ id: "pending-unlisted-archive", mailbox: "Archive/2026", movePending: true, archived: true }),
        expect.objectContaining({ id: "unverified-archive", mailbox: "Archive", movePending: false, moveLocationUnverified: true }),
      ]),
    });
    expect(detail.json()).toMatchObject({ id: "pending-archive", mailbox: "Archive", movePending: true });
    expect(intentDetail.json()).toMatchObject({ id: "pending-intent", mailbox: "INBOX", movePending: true, archived: false });
  });
});

describe("composeAttachmentContent", () => {
  it("returns content unchanged when there are no attachments", () => {
    expect(composeAttachmentContent("hello", undefined)).toBe("hello");
    expect(composeAttachmentContent("hello", [{ name: "a.txt", type: "text/plain" }])).toBe("hello");
  });

  it("prefixes attachment text blocks ahead of the user content", () => {
    const composed = composeAttachmentContent("check it", [
      { name: "a.txt", type: "text/plain", text: "alpha" },
      { name: "b.pdf", type: "application/pdf", text: "beta" },
    ]);
    expect(composed).toBe("[file: a.txt]\nalpha\n[/file]\n\n[file: b.pdf]\nbeta\n[/file]\n\ncheck it");
  });

  it("marks truncated text with a (truncated) marker", () => {
    const composed = composeAttachmentContent("q", [
      { name: "big.txt", type: "text/plain", text: "x".repeat(AGENT_ATTACHMENT_TEXT_LIMIT) },
    ]);
    expect(composed.startsWith("[file: big.txt (truncated)]\n")).toBe(true);
  });

  it("keeps content unchanged when no attachment carries text", () => {
    expect(composeAttachmentContent("plain", [{ name: "a.txt", type: "text/plain", token: "out_00000000-0000-4000-8000-000000000000" }])).toBe("plain");
  });
});

