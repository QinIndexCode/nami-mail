import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { RuntimeContext } from "../types.js";
import { normalizeLocale, oauthCallbackCopy } from "../localization.js";
import { getAppSettings, type AppSettings } from "../settings.js";
import { routeErrorCodeForStatus, ROUTE_ERROR_CODES } from "./error-codes.js";
import { escapeHtml } from "./oauth.js";
import {
  ChatGptPlanCredentialError,
  ChatGptPlanCredentialStore,
} from "../agent/siwc/credential-store.js";
import {
  ChatGptPlanOAuthService,
  SiwcOAuthError,
  createOAuth4WebApiTransport,
} from "../agent/siwc/oauth.js";
import { SiwcInferenceError, SiwcInferenceProvider } from "../agent/siwc/inference.js";

export type ChatGptPlanRouteDeps = {
  context: RuntimeContext;
  service?: ChatGptPlanOAuthService;
  fetchImpl?: typeof fetch;
  /** Loopback origin used for the OAuth callback. Defaults to the listening address. */
  publicBaseUrl?: string;
};

const startBodySchema = z.object({
  credentialId: z.string().min(1).max(128).optional(),
}).strict();

const consentBodySchema = z.object({
  enabled: z.boolean(),
}).strict();

const credentialParamsSchema = z.object({
  id: z.string().min(1).max(128),
}).strict();

const attemptParamsSchema = z.object({
  attemptId: z.string().min(1).max(128),
}).strict();

function isLoopbackBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:"
      && url.hostname === "127.0.0.1"
      && url.port.length > 0
      && (url.pathname === "/" || url.pathname === "");
  } catch {
    return false;
  }
}

function defaultLoopbackBaseUrl(app: FastifyInstance): string {
  const address = app.server.address();
  if (!address || typeof address === "string") {
    throw new Error("ChatGPT plan routes require a listening TCP server.");
  }
  return `http://127.0.0.1:${address.port}`;
}

function callbackPage(settings: Pick<AppSettings, "locale" | "theme">, ok: boolean, detail?: string): string {
  const locale = normalizeLocale(settings.locale);
  const copy = oauthCallbackCopy(locale, ok);
  const title = escapeHtml(copy.title);
  const content = detail && (ok
    ? `<dl><dt>ChatGPT</dt><dd>${escapeHtml(detail)}</dd></dl>`
    : `<p class="detail" role="alert">${escapeHtml(detail)}</p>`);
  return `<!doctype html>
<html lang="${locale}" data-theme="${settings.theme}">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
:root{color-scheme:light dark}
:root[data-theme="light"]{color-scheme:light}
:root[data-theme="dark"]{color-scheme:dark}
body{margin:0;min-height:100dvh;box-sizing:border-box;display:grid;place-items:center;padding:20px;background:light-dark(#f2f2f4,#09090a);color:light-dark(#20212a,#f0f1f5);font:14px/1.5 system-ui,sans-serif}
main{box-sizing:border-box;width:min(100%,410px);padding:22px;border:1px solid light-dark(#20212a24,#ffffff24);border-radius:14px;background:light-dark(#fff,#17181d);overflow-wrap:anywhere}
h1{font-size:17px;margin:0 0 12px}
p,dl{margin:0;color:light-dark(#575b68,#bec1cc)}
dl,.detail{border-top:1px solid light-dark(#20212a24,#ffffff24);padding-block:10px;margin-bottom:8px}
dl{display:flex;flex-wrap:wrap;gap:4px 12px;justify-content:space-between}
dd{margin:0;color:light-dark(#20212a,#f0f1f5)}
</style>
</head>
<body>
<main>
<h1>${title}</h1>
${content ?? ""}
<p>${escapeHtml(copy.message)}</p>
</main>
${ok ? "<script>setTimeout(function(){window.close();},1200);</script>" : ""}
</body>
</html>`;
}

function sendOAuthError(reply: { code: (statusCode: number) => { send: (body: unknown) => unknown } }, error: unknown) {
  if (error instanceof SiwcInferenceError) {
    const status = error.agentError.details?.credentialCode === "credential_not_found" ? 404 : error.statusCode;
    return reply.code(status).send({
      ok: false,
      code: routeErrorCodeForStatus(status),
      message: error.agentError.message,
      retryable: error.agentError.retryable,
    });
  }
  if (error instanceof SiwcOAuthError) {
    const status = error.code === "credential_not_found"
      ? 404
      : error.code === "credential_changed"
        ? 409
        : error.code === "token_exchange_failed" || error.code === "identity_invalid" || error.code === "identity_mismatch" || error.code === "plan_not_granted" || error.code === "no_refresh_token" || error.code === "reauth_required" || error.code === "refresh_failed"
          ? 422
          : 400;
    return reply.code(status).send({
      ok: false,
      code: routeErrorCodeForStatus(status),
      reason: error.code,
      message: error.message,
      retryable: error.retryable,
    });
  }
  if (error instanceof ChatGptPlanCredentialError) {
    return reply.code(error.code === "credential_not_found" ? 404 : 400).send({
      ok: false,
      code: error.code === "credential_not_found" ? ROUTE_ERROR_CODES.not_found : ROUTE_ERROR_CODES.invalid_argument,
      reason: error.code,
      message: error.message,
      retryable: false,
    });
  }
  return reply.code(500).send({
    ok: false,
    code: ROUTE_ERROR_CODES.agent_internal,
    message: "The ChatGPT account operation could not be completed.",
    retryable: true,
  });
}

export function registerChatGptPlanRoutes(app: FastifyInstance, deps: ChatGptPlanRouteDeps): void {
  const configuredBaseUrl = deps.publicBaseUrl;
  if (configuredBaseUrl && !isLoopbackBaseUrl(configuredBaseUrl)) {
    throw new Error("ChatGPT plan callback must use a loopback 127.0.0.1 origin.");
  }
  const service = deps.service ?? new ChatGptPlanOAuthService(
    new ChatGptPlanCredentialStore(deps.context.db, deps.context.masterKey),
    createOAuth4WebApiTransport(),
  );

  app.get("/api/agent/chatgpt-plan/credentials", async () => ({
    ok: true,
    items: service.list(),
    quarantined: service.listQuarantined(),
  }));

  app.get("/api/agent/chatgpt-plan/credentials/:id/models", async (request, reply) => {
    const params = credentialParamsSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument });
    const { id } = params.data;
    const provider = new SiwcInferenceProvider({
      id,
      fetchImpl: deps.fetchImpl,
      getAccessToken: (_signal, mode) => service.accessTokenForRequest(id, mode),
    });
    try {
      return { ok: true, items: await provider.listModels({ mode: "interactive" }) };
    } catch (error) {
      return sendOAuthError(reply, error);
    }
  });

  app.post("/api/agent/chatgpt-plan/connect/start", async (request, reply) => {
    const parsed = startBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        code: ROUTE_ERROR_CODES.invalid_argument,
        message: parsed.error.issues[0]?.message ?? "Invalid request.",
        retryable: false,
      });
    }
    try {
      const publicBaseUrl = configuredBaseUrl ?? defaultLoopbackBaseUrl(app);
      const attempt = service.start({
        redirectUri: `${publicBaseUrl}/auth/callback`,
        credentialId: parsed.data.credentialId,
      });
      return {
        ok: true,
        ...attempt,
      };
    } catch (error) {
      return sendOAuthError(reply, error);
    }
  });

  app.get("/api/agent/chatgpt-plan/attempts/:attemptId", async (request, reply) => {
    const parsed = attemptParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: "Invalid attempt id." });
    }
    const attempt = service.getAttempt(parsed.data.attemptId);
    if (!attempt) {
      return reply.code(404).send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "The ChatGPT sign-in attempt was not found." });
    }
    return { ok: true, attempt };
  });

  app.patch("/api/agent/chatgpt-plan/credentials/:id/consent", async (request, reply) => {
    const params = credentialParamsSchema.safeParse(request.params);
    const body = consentBodySchema.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.code(400).send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: "Invalid consent request." });
    }
    try {
      return { ok: true, item: service.setBackgroundConsent(params.data.id, body.data.enabled) };
    } catch (error) {
      return sendOAuthError(reply, error);
    }
  });

  app.post("/api/agent/chatgpt-plan/credentials/:id/disconnect", async (request, reply) => {
    const params = credentialParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: "Invalid credential id." });
    }
    try {
      const result = await service.disconnect(params.data.id);
      return { ok: true, ...result };
    } catch (error) {
      return sendOAuthError(reply, error);
    }
  });

  // Only rows this build cannot read (for example, written by a newer build)
  // may be deleted here; a usable credential goes through disconnect.
  app.delete("/api/agent/chatgpt-plan/credentials/:id", async (request, reply) => {
    const params = credentialParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: "Invalid credential id." });
    }
    try {
      if (!service.deleteQuarantined(params.data.id)) {
        return reply.code(404).send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "The ChatGPT credential was not found." });
      }
      return { ok: true };
    } catch (error) {
      return sendOAuthError(reply, error);
    }
  });

  // SIWC requires the loopback callback path to be /auth/callback.
  app.get("/auth/callback", async (request, reply) => {
    const settings = getAppSettings(deps.context.db);
    try {
      const callbackUrl = new URL(request.raw.url ?? request.url, "http://127.0.0.1");
      const result = await service.complete(callbackUrl.toString());
      return reply
        .code(200)
        .type("text/html; charset=utf-8")
        .send(callbackPage(settings, true, result.email ?? undefined));
    } catch (error) {
      const detail = error instanceof Error ? error.message : undefined;
      return reply
        .code(400)
        .type("text/html; charset=utf-8")
        .send(callbackPage(settings, false, detail));
    }
  });
}
