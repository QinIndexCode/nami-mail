import fs from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openDatabase, type DatabaseHandle } from "../src/db.js";
import { TranslationService } from "../src/translation.js";

describe("selected message translation route", () => {
  let app: FastifyInstance;
  let db: DatabaseHandle;
  let outboundDirectory: string;
  let fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    outboundDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "nami-mail-translation-"));
    fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      translatedText: "A translated private message.",
      detectedLanguage: { language: "en" },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "account-translation",
      "reader@example.test",
      "custom",
      "Example Mail",
      "encrypted",
      "imap.example.test",
      993,
      1,
      "smtp.example.test",
      465,
      1,
      "email",
      "connected",
      new Date().toISOString(),
    );
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "message-translation",
      "account-translation",
      "INBOX",
      1,
      "Do not send this subject",
      "Sender",
      "sender@example.test",
      "[]",
      new Date().toISOString(),
      "Do not send this snippet",
      "Only this private body is eligible for translation.",
      "<p>Do not send raw HTML.</p>",
      "[]",
      0,
      1,
      new Date().toISOString(),
    );

    app = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 9),
      outboundAttachmentDirectory: outboundDirectory,
      translationService: new TranslationService({
        endpoint: "https://translate.example.test/translate",
        fetchImpl,
      }),
    });
  });

  afterEach(async () => {
    await app.close();
    db.close();
    fs.rmSync(outboundDirectory, { recursive: true, force: true });
  });

  it("translates only the selected message plain-text body after an explicit request", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/messages/message-translation/translate",
      payload: { targetLocale: "zh-CN" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      targetLocale: "zh-CN",
      translatedText: "A translated private message.",
      detectedLanguage: "en",
    });
    expect(response.body).not.toContain("Only this private body");
    const request = fetchImpl.mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toMatchObject({
      q: "Only this private body is eligible for translation.",
      source: "auto",
      target: "zh",
      format: "text",
    });
    expect(String(request?.body)).not.toContain("Do not send this subject");
    expect(String(request?.body)).not.toContain("Do not send this snippet");
    expect(String(request?.body)).not.toContain("Do not send raw HTML");
  });

  it("reports whether translation is available without disclosing service configuration", async () => {
    const response = await app.inject({ method: "GET", url: "/api/translation/status" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ enabled: true });
    expect(response.body).not.toContain("translate.example.test");
  });

  it("does not call a provider when the selected message is unavailable", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/messages/not-stored/translate",
      payload: { targetLocale: "zh-CN" },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ ok: false, code: "translation_content_unavailable" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("protects translation status and requests with the desktop session capability", async () => {
    // Generated per run so the fixture carries no credential literal; both
    // sides read the same variable, so the header/buildApp pairing is what's
    // under test.
    const sessionToken = `translation-session-${randomBytes(12).toString("hex")}`;
    await app.close();
    app = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 9),
      outboundAttachmentDirectory: outboundDirectory,
      translationService: new TranslationService({
        endpoint: "https://translate.example.test/translate",
        fetchImpl,
      }),
    }, { localApiAccessToken: sessionToken });

    const unauthorizedStatus = await app.inject({ method: "GET", url: "/api/translation/status" });
    const unauthorizedTranslate = await app.inject({
      method: "POST",
      url: "/api/messages/message-translation/translate",
      payload: { targetLocale: "zh-CN" },
    });
    const authorizedStatus = await app.inject({
      method: "GET",
      url: "/api/translation/status",
      headers: { "x-nami-api-token": sessionToken },
    });
    const authorizedTranslate = await app.inject({
      method: "POST",
      url: "/api/messages/message-translation/translate",
      headers: { "x-nami-api-token": sessionToken },
      payload: { targetLocale: "zh-CN" },
    });

    expect(unauthorizedStatus.statusCode).toBe(401);
    expect(unauthorizedTranslate.statusCode).toBe(401);
    expect(unauthorizedTranslate.body).not.toContain(sessionToken);
    expect(authorizedStatus.json()).toEqual({ enabled: true });
    expect(authorizedTranslate.statusCode).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("protects translation configuration requests and allows the PUT preflight", async () => {
    await app.close();
    const configurationToken = `translation-configuration-${randomBytes(12).toString("hex")}`;
    app = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 9),
      outboundAttachmentDirectory: outboundDirectory,
    }, { localApiAccessToken: configurationToken });

    const unauthorizedRead = await app.inject({ method: "GET", url: "/api/translation/configuration" });
    const authorizedRead = await app.inject({
      method: "GET",
      url: "/api/translation/configuration",
      headers: { "x-nami-api-token": configurationToken },
    });
    const unauthorizedWrite = await app.inject({
      method: "PUT",
      url: "/api/translation/configuration",
      payload: { endpoint: "https://translate.example.test/translate" },
    });
    const authorizedWrite = await app.inject({
      method: "PUT",
      url: "/api/translation/configuration",
      headers: { "x-nami-api-token": configurationToken },
      payload: { endpoint: "https://translate.example.test/translate" },
    });
    const unauthorizedDelete = await app.inject({ method: "DELETE", url: "/api/translation/configuration" });
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/api/translation/configuration",
      headers: {
        origin: "http://127.0.0.1:5173",
        "access-control-request-method": "PUT",
      },
    });

    expect(unauthorizedRead.statusCode).toBe(401);
    expect(authorizedRead.statusCode).toBe(200);
    expect(unauthorizedWrite.statusCode).toBe(401);
    expect(authorizedWrite.statusCode).toBe(200);
    expect(unauthorizedDelete.statusCode).toBe(401);
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-methods"]).toContain("PUT");
  });

  it("rejects unsupported target languages before the translation service is called", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/messages/message-translation/translate",
      payload: { targetLocale: "fr-FR" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ ok: false, code: "translation_invalid_target" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns a stable setup error without exposing mail text when translation is disabled", async () => {
    await app.close();
    app = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 9),
      outboundAttachmentDirectory: outboundDirectory,
      translationService: new TranslationService(),
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/messages/message-translation/translate",
      payload: { targetLocale: "en-US" },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ ok: false, code: "translation_not_configured" });
    expect(response.body).not.toContain("Only this private body");

    const status = await app.inject({ method: "GET", url: "/api/translation/status" });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ enabled: false });
  });

  it("stores translation service configuration without returning an API key", async () => {
    await app.close();
    app = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 9),
      outboundAttachmentDirectory: outboundDirectory,
    });
    // Generated per run so the fixture carries no credential literal.
    const apiKey = `reader-secret-${randomBytes(12).toString("hex")}`;
    const endpoint = "https://translate.example.test/translate";

    const saved = await app.inject({
      method: "PUT",
      url: "/api/translation/configuration",
      payload: { endpoint, apiKey, timeoutMs: 18_000 },
    });
    const loaded = await app.inject({ method: "GET", url: "/api/translation/configuration" });
    const status = await app.inject({ method: "GET", url: "/api/translation/status" });
    const blankEndpoint = await app.inject({
      method: "PUT",
      url: "/api/translation/configuration",
      payload: { endpoint: "" },
    });
    const unchanged = await app.inject({ method: "GET", url: "/api/translation/configuration" });
    const removed = await app.inject({ method: "DELETE", url: "/api/translation/configuration" });
    const row = db.prepare("SELECT translation_configuration FROM app_settings WHERE id = 1").get() as {
      translation_configuration: string | null;
    };

    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      ok: true,
      endpoint,
      timeoutMs: 18_000,
      apiKeyConfigured: true,
      source: "local",
    });
    expect(saved.body).not.toContain(apiKey);
    expect(loaded.statusCode).toBe(200);
    expect(loaded.json()).toMatchObject({ ok: true, endpoint, apiKeyConfigured: true });
    expect(loaded.body).not.toContain(apiKey);
    expect(status.json()).toEqual({ enabled: true });
    expect(blankEndpoint.statusCode).toBe(400);
    expect(blankEndpoint.json()).toMatchObject({ ok: false, code: "translation_configuration_invalid" });
    expect(unchanged.json()).toMatchObject({ ok: true, endpoint, apiKeyConfigured: true, source: "local" });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({
      ok: true,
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
    expect(row.translation_configuration).toBeNull();
  });

  it("saves built-in provider order and uses it immediately and after restarting", async () => {
    await app.close();
    const context = {
      db,
      masterKey: Buffer.alloc(32, 9),
      outboundAttachmentDirectory: outboundDirectory,
    };
    const builtinFetch = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
      responseData: { translatedText: "Translated with MyMemory." },
    }));
    vi.stubGlobal("fetch", builtinFetch);
    try {
      app = await buildApp(context);
      const url = "/api/translation/configuration";
      const order = { primary: "mymemory", backup: "google" };
      const saved = await app.inject({ method: "PUT", url, payload: order });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ ok: true, ...order, enabled: false, endpoint: "", source: "none" });
      expect((await app.inject("/api/translation/status")).json()).toEqual({ enabled: true, mode: "builtin" });

      const translate = () => app.inject({
        method: "POST",
        url: "/api/messages/message-translation/translate",
        payload: { targetLocale: "zh-CN" },
      });
      expect((await translate()).json()).toMatchObject({ ok: true, translatedText: "Translated with MyMemory." });
      expect(String(builtinFetch.mock.calls[0]?.[0])).toContain("api.mymemory.translated.net");
      expect(builtinFetch).toHaveBeenCalledTimes(1);

      await app.close();
      app = await buildApp(context);
      expect((await app.inject(url)).json()).toMatchObject({ ok: true, ...order, source: "none" });
      expect((await translate()).json()).toMatchObject({ ok: true, translatedText: "Translated with MyMemory." });
      expect(String(builtinFetch.mock.calls[1]?.[0])).toContain("api.mymemory.translated.net");
      expect(builtinFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the saved API key when a preference-only patch selects a configured custom provider", async () => {
    await app.close();
    const context = {
      db,
      masterKey: Buffer.alloc(32, 9),
      outboundAttachmentDirectory: outboundDirectory,
    };
    const customFetch = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
      translatedText: "Translated with the custom service.",
    }));
    vi.stubGlobal("fetch", customFetch);
    try {
      app = await buildApp(context);
      const url = "/api/translation/configuration";
      const endpoint = "https://translate.example.test/translate";
      const apiKey = `reader-secret-${randomBytes(12).toString("hex")}`;
      expect((await app.inject({ method: "PUT", url, payload: { endpoint, apiKey } })).statusCode).toBe(200);
      const saved = await app.inject({ method: "PUT", url, payload: { primary: "custom", backup: "mymemory" } });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ endpoint, source: "local", apiKeyConfigured: true, primary: "custom" });
      expect(saved.body).not.toContain(apiKey);

      await app.close();
      app = await buildApp(context);
      const translated = await app.inject({
        method: "POST",
        url: "/api/messages/message-translation/translate",
        payload: { targetLocale: "zh-CN" },
      });
      expect(translated.json()).toMatchObject({ ok: true, translatedText: "Translated with the custom service." });
      expect(customFetch).toHaveBeenCalledTimes(1);
      expect(String(customFetch.mock.calls[0]?.[0])).toBe(endpoint);
      expect(JSON.parse(String(customFetch.mock.calls[0]?.[1]?.body))).toMatchObject({ api_key: apiKey });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects duplicate and unavailable provider choices without changing the saved order", async () => {
    await app.close();
    app = await buildApp({ db, masterKey: Buffer.alloc(32, 9), outboundAttachmentDirectory: outboundDirectory });
    const url = "/api/translation/configuration";
    const order = { primary: "mymemory", backup: "google" };
    expect((await app.inject({ method: "PUT", url, payload: order })).statusCode).toBe(200);
    for (const payload of [
      { primary: "mymemory", backup: "mymemory" },
      { primary: "google" },
      { primary: "custom", backup: "mymemory" },
      { primary: "mymemory", backup: "custom" },
    ]) {
      const rejected = await app.inject({ method: "PUT", url, payload });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toMatchObject({ ok: false, code: "translation_configuration_invalid" });
    }
    expect((await app.inject(url)).json()).toMatchObject(order);
  });

  it("returns a classified transport failure without exposing the selected mail body", async () => {
    const fetchError = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }),
    });
    fetchImpl.mockRejectedValueOnce(fetchError);

    const response = await app.inject({
      method: "POST",
      url: "/api/messages/message-translation/translate",
      payload: { targetLocale: "zh-CN" },
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ ok: false, code: "translation_connection_refused" });
    expect(response.body).not.toContain("Only this private body");
  });

  it("aborts an in-flight translation before Fastify waits for route handlers to close", async () => {
    await app.close();
    let resolveFetchStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      resolveFetchStarted = resolve;
    });
    let aborted = false;
    const slowFetch = vi.fn<typeof fetch>((_input, init) => new Promise<Response>((_resolve, reject) => {
      resolveFetchStarted?.();
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    }));
    app = await buildApp({
      db,
      masterKey: Buffer.alloc(32, 9),
      outboundAttachmentDirectory: outboundDirectory,
      translationService: new TranslationService({
        endpoint: "https://translate.example.test/translate",
        fetchImpl: slowFetch,
      }),
    });

    const pendingRequest = app.inject({
      method: "POST",
      url: "/api/messages/message-translation/translate",
      payload: { targetLocale: "zh-CN" },
    });
    await fetchStarted;
    const close = app.close();
    const response = await pendingRequest;
    await close;

    expect(aborted).toBe(true);
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ ok: false, code: "translation_service_unavailable" });
    expect(response.body).not.toContain("Only this private body");
  });
});
