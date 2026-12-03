import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { RuntimeContext } from "../types.js";
import { ROUTE_ERROR_CODES } from "./error-codes.js";
import {
  ChatGptPlanCredentialError,
  ChatGptPlanCredentialStore,
} from "../agent/siwc/credential-store.js";
import {
  ChatGptPlanOAuthService,
  SiwcOAuthError,
  createOAuth4WebApiTransport,
} from "../agent/siwc/oauth.js";

export type ChatGptPlanRouteDeps = {
  context: RuntimeContext;
  service?: ChatGptPlanOAuthService;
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

function callbackPage(ok: boolean, message: string): string {
  const title = ok ? "ChatGPT account connected" : "ChatGPT account connection failed";
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="font-family:system-ui,sans-serif;padding:32px;line-height:1.5">
<h1 style="font-size:18px">${title}</h1>
<p>${message}</p>
<p>You can close this window and return to Nami Mail.</p>
<script>setTimeout(function(){window.close();},1200);</script>
</body>
</html>`;
}

function sendOAuthError(reply: { code: (statusCode: number) => { send: (body: unknown) => unknown } }, error: unknown) {
  if (error instanceof SiwcOAuthError) {
    const status = error.code === "credential_not_found"
      ? 404
      : error.code === "token_exchange_failed" || error.code === "identity_invalid" || error.code === "identity_mismatch" || error.code === "plan_not_granted" || error.code === "no_refresh_token" || error.code === "reauth_required" || error.code === "refresh_failed"
        ? 422
        : 400;
    return reply.code(status).send({
      ok: false,
      code: status === 404
        ? ROUTE_ERROR_CODES.not_found
        : status === 422
          ? ROUTE_ERROR_CODES.unprocessable
          : ROUTE_ERROR_CODES.invalid_argument,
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
    try {
      const callbackUrl = new URL(request.raw.url ?? request.url, "http://127.0.0.1");
      const result = await service.complete(callbackUrl.toString());
      return reply
        .code(200)
        .type("text/html; charset=utf-8")
        .send(callbackPage(true, result.email ? `Connected as ${result.email}.` : "The ChatGPT account is connected."));
    } catch (error) {
      const message = error instanceof Error ? error.message : "The ChatGPT account could not be connected.";
      return reply
        .code(400)
        .type("text/html; charset=utf-8")
        .send(callbackPage(false, message));
    }
  });
}
