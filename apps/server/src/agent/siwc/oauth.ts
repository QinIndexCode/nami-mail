import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as oauth from "oauth4webapi";
import {
  type ChatGptPlanCredentialQuarantine,
  type ChatGptPlanCredentialStore,
  type ChatGptPlanCredentialSecret,
  type ChatGptPlanCredentialSummary,
} from "./credential-store.js";

export const SIWC_ISSUER = "https://auth.openai.com";
export const SIWC_DISCOVERY_URL = `${SIWC_ISSUER}/.well-known/openid-configuration`;
export const SIWC_AUTHORIZE_ENDPOINT = `${SIWC_ISSUER}/api/accounts/authorize`;
export const SIWC_RESOURCE = "https://api.openai.com/v1";
export const SIWC_DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const SIWC_AGENT_NAME = "Nami Mail";
export const SIWC_REQUIRED_SCOPE = "chatgpt.tokens.use.direct";
export const SIWC_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  SIWC_REQUIRED_SCOPE,
] as const;

const ATTEMPT_TTL_MS = 10 * 60_000;

export type SiwcOAuthErrorCode =
  | "invalid_state"
  | "attempt_expired"
  | "authorization_denied"
  | "token_exchange_failed"
  | "identity_invalid"
  | "plan_not_granted"
  | "credential_not_found"
  | "no_refresh_token"
  | "refresh_failed";

export class SiwcOAuthError extends Error {
  constructor(
    readonly code: SiwcOAuthErrorCode,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "SiwcOAuthError";
  }
}

export type SiwcTokenResult = {
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  tokenType: string;
  expiresAt: string;
  earliestRefreshAt: string | null;
  scopes: string[];
};

export type SiwcExchangeResult = SiwcTokenResult & {
  subject: string;
  email: string | null;
  issuer: string;
};

export type SiwcOAuthTransport = {
  exchangeCode(input: {
    clientId: string;
    callbackUrl: string;
    redirectUri: string;
    codeVerifier: string;
    nonce: string;
    hostId: string;
  }): Promise<SiwcExchangeResult>;
  refresh(input: {
    clientId: string;
    refreshToken: string;
    hostId: string;
  }): Promise<SiwcTokenResult>;
  revoke(input: {
    clientId: string;
    refreshToken: string;
  }): Promise<void>;
};

export type SiwcAttemptStatus =
  | { status: "pending"; authorizationUrl: string; expiresAt: string }
  | { status: "completed"; credentialId: string; email: string | null }
  | { status: "failed"; code: SiwcOAuthErrorCode | "unknown"; message: string };

type Attempt = {
  id: string;
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  credentialId: string | null;
  hostId: string;
  agentNameHint: string | null;
  authorizationUrl: string;
  createdAt: number;
  expiresAt: number;
  result: SiwcAttemptStatus;
};

export type StartChatGptPlanConnectInput = {
  redirectUri: string;
  credentialId?: string | null;
};

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function codeChallengeFor(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function parseScopes(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(/\s+/).filter((item) => item.length > 0);
}

function hasPlanScope(scopes: readonly string[]): boolean {
  return scopes.includes(SIWC_REQUIRED_SCOPE);
}

export function buildSiwcAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  hostId: string;
  agentNameHint?: string | null;
  idTokenHint?: string | null;
  loginHint?: string | null;
}): string {
  const url = new URL(SIWC_AUTHORIZE_ENDPOINT);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", SIWC_SCOPES.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("nonce", input.nonce);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", SIWC_RESOURCE);
  url.searchParams.set("ext_agent_host_id", input.hostId);
  if (input.agentNameHint) url.searchParams.set("agent_name_hint", input.agentNameHint);
  if (input.idTokenHint) url.searchParams.set("id_token_hint", input.idTokenHint);
  if (input.loginHint) url.searchParams.set("login_hint", input.loginHint);
  return url.toString();
}

/**
 * Owns the ChatGPT account authorization lifecycle.
 *
 * Network exchange is behind {@link SiwcOAuthTransport}. Tests replace it with
 * a fake so state handling, storage and consent can be verified without a
 * real ChatGPT account; production uses `createOAuth4WebApiTransport`.
 */
export class ChatGptPlanOAuthService {
  private readonly attempts = new Map<string, Attempt>();
  private readonly attemptsByState = new Map<string, Attempt>();

  constructor(
    private readonly store: ChatGptPlanCredentialStore,
    private readonly transport: SiwcOAuthTransport,
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(input: StartChatGptPlanConnectInput): { attemptId: string; authorizationUrl: string; expiresAt: string } {
    this.pruneExpiredAttempts();
    const existing = input.credentialId ? this.requireCredential(input.credentialId) : undefined;
    const hostId = existing?.hostId ?? this.store.getOrCreateHostId();
    const clientId = existing?.clientId ?? SIWC_DYNAMIC_CLIENT_ID;
    const state = randomToken();
    const nonce = randomToken();
    const codeVerifier = randomToken();
    const authorizationUrl = buildSiwcAuthorizationUrl({
      clientId,
      redirectUri: input.redirectUri,
      state,
      nonce,
      codeChallenge: codeChallengeFor(codeVerifier),
      hostId,
      agentNameHint: existing ? null : SIWC_AGENT_NAME,
      idTokenHint: existing?.idToken ?? null,
      loginHint: existing?.email ?? null,
    });
    const createdAt = this.now().getTime();
    const attempt: Attempt = {
      id: randomUUID(),
      state,
      nonce,
      codeVerifier,
      redirectUri: input.redirectUri,
      clientId,
      credentialId: existing?.id ?? null,
      hostId,
      agentNameHint: existing ? null : SIWC_AGENT_NAME,
      authorizationUrl,
      createdAt,
      expiresAt: createdAt + ATTEMPT_TTL_MS,
      result: {
        status: "pending",
        authorizationUrl,
        expiresAt: new Date(createdAt + ATTEMPT_TTL_MS).toISOString(),
      },
    };
    this.attempts.set(attempt.id, attempt);
    this.attemptsByState.set(state, attempt);
    return {
      attemptId: attempt.id,
      authorizationUrl,
      expiresAt: attempt.result.status === "pending" ? attempt.result.expiresAt : new Date(attempt.expiresAt).toISOString(),
    };
  }

  list(): ChatGptPlanCredentialSummary[] {
    return this.store.list();
  }

  /** Rows stored by another build that this one can see but not use. */
  listQuarantined(): ChatGptPlanCredentialQuarantine[] {
    return this.store.listQuarantined();
  }

  setBackgroundConsent(credentialId: string, enabled: boolean): ChatGptPlanCredentialSummary {
    return this.store.setBackgroundConsent(credentialId, enabled);
  }

  getAttempt(attemptId: string): SiwcAttemptStatus | undefined {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return undefined;
    if (attempt.result.status === "pending" && attempt.expiresAt <= this.now().getTime()) {
      attempt.result = { status: "failed", code: "attempt_expired", message: "The ChatGPT sign-in attempt expired." };
    }
    return attempt.result;
  }

  async complete(callbackUrl: string): Promise<{ credentialId: string; email: string | null }> {
    const url = new URL(callbackUrl);
    const state = url.searchParams.get("state");
    const attempt = state ? this.attemptsByState.get(state) : undefined;
    if (!attempt) throw new SiwcOAuthError("invalid_state", "The ChatGPT sign-in state is invalid or already used.");
    if (attempt.result.status !== "pending") {
      throw new SiwcOAuthError("invalid_state", "The ChatGPT sign-in attempt is no longer pending.");
    }
    if (attempt.expiresAt <= this.now().getTime()) {
      this.fail(attempt, "attempt_expired", "The ChatGPT sign-in attempt expired.");
      throw new SiwcOAuthError("attempt_expired", "The ChatGPT sign-in attempt expired.");
    }
    this.attemptsByState.delete(state!);

    const error = url.searchParams.get("error");
    if (error) {
      const message = url.searchParams.get("error_description") ?? error;
      this.fail(attempt, "authorization_denied", message);
      throw new SiwcOAuthError("authorization_denied", message);
    }
    const code = url.searchParams.get("code");
    if (!code) {
      this.fail(attempt, "token_exchange_failed", "The ChatGPT callback did not include an authorization code.");
      throw new SiwcOAuthError("token_exchange_failed", "The ChatGPT callback did not include an authorization code.");
    }

    // On the first sign-in the callback carries the client_id issued to this
    // registration. Later sign-ins reuse the stored one.
    const issuedClientId = url.searchParams.get("client_id") ?? attempt.clientId;

    let exchanged: SiwcExchangeResult;
    try {
      exchanged = await this.transport.exchangeCode({
        clientId: issuedClientId,
        callbackUrl,
        redirectUri: attempt.redirectUri,
        codeVerifier: attempt.codeVerifier,
        nonce: attempt.nonce,
        hostId: attempt.hostId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "The ChatGPT token exchange failed.";
      this.fail(attempt, "token_exchange_failed", message);
      throw new SiwcOAuthError("token_exchange_failed", message, true);
    }

    if (!exchanged.subject) {
      this.fail(attempt, "identity_invalid", "The ChatGPT identity token did not include a subject.");
      throw new SiwcOAuthError("identity_invalid", "The ChatGPT identity token did not include a subject.");
    }
    if (!hasPlanScope(exchanged.scopes)) {
      this.fail(attempt, "plan_not_granted", "This ChatGPT account did not grant plan usage to Nami Mail.");
      throw new SiwcOAuthError("plan_not_granted", "This ChatGPT account did not grant plan usage to Nami Mail.");
    }

    try {
      const credential = attempt.credentialId
        ? this.store.updateTokens(attempt.credentialId, {
          accessToken: exchanged.accessToken,
          refreshToken: exchanged.refreshToken,
          idToken: exchanged.idToken,
          tokenType: exchanged.tokenType,
          expiresAt: exchanged.expiresAt,
          earliestRefreshAt: exchanged.earliestRefreshAt,
          scopes: exchanged.scopes,
        })
        : this.store.create({
          email: exchanged.email,
          subject: exchanged.subject,
          issuer: exchanged.issuer,
          clientId: issuedClientId,
          hostId: attempt.hostId,
          scopes: exchanged.scopes,
          accessToken: exchanged.accessToken,
          refreshToken: exchanged.refreshToken,
          idToken: exchanged.idToken,
          tokenType: exchanged.tokenType,
          expiresAt: exchanged.expiresAt,
          earliestRefreshAt: exchanged.earliestRefreshAt,
        });
      attempt.result = { status: "completed", credentialId: credential.id, email: credential.email };
      return { credentialId: credential.id, email: credential.email };
    } catch (error) {
      const message = error instanceof Error ? error.message : "The ChatGPT credential could not be stored.";
      this.fail(attempt, "token_exchange_failed", message);
      throw new SiwcOAuthError("token_exchange_failed", message);
    }
  }

  async refresh(credentialId: string): Promise<ChatGptPlanCredentialSummary> {
    const credential = this.requireCredential(credentialId);
    if (!credential.refreshToken) {
      this.store.markReauthRequired(credentialId, "no_refresh_token", "The ChatGPT credential has no refresh token.");
      throw new SiwcOAuthError("no_refresh_token", "The ChatGPT credential has no refresh token.");
    }
    let refreshed: SiwcTokenResult;
    try {
      refreshed = await this.transport.refresh({
        clientId: credential.clientId,
        refreshToken: credential.refreshToken,
        hostId: credential.hostId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "The ChatGPT token refresh failed.";
      this.store.markReauthRequired(credentialId, "refresh_failed", message);
      throw new SiwcOAuthError("refresh_failed", message, true);
    }
    if (refreshed.scopes.length > 0 && !hasPlanScope(refreshed.scopes)) {
      this.store.markReauthRequired(credentialId, "plan_not_granted", "This ChatGPT account no longer grants plan usage.");
      throw new SiwcOAuthError("plan_not_granted", "This ChatGPT account no longer grants plan usage.");
    }
    return this.store.updateTokens(credentialId, {
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      idToken: refreshed.idToken,
      tokenType: refreshed.tokenType,
      expiresAt: refreshed.expiresAt,
      earliestRefreshAt: refreshed.earliestRefreshAt,
      scopes: refreshed.scopes.length > 0 ? refreshed.scopes : credential.scopes,
    });
  }

  async disconnect(credentialId: string): Promise<{ revokedRemote: boolean }> {
    const credential = this.store.get(credentialId);
    if (!credential) throw new SiwcOAuthError("credential_not_found", "The ChatGPT credential was not found.");
    let revokedRemote = false;
    if (credential.refreshToken) {
      try {
        await this.transport.revoke({ clientId: credential.clientId, refreshToken: credential.refreshToken });
        revokedRemote = true;
      } catch {
        // Local removal must still succeed when revocation cannot be confirmed.
      }
    }
    this.store.delete(credentialId);
    return { revokedRemote };
  }

  private requireCredential(credentialId: string): ChatGptPlanCredentialSecret {
    const credential = this.store.get(credentialId);
    if (!credential) throw new SiwcOAuthError("credential_not_found", "The ChatGPT credential was not found.");
    return credential;
  }

  private fail(attempt: Attempt, code: SiwcOAuthErrorCode | "unknown", message: string): void {
    attempt.result = { status: "failed", code, message };
  }

  private pruneExpiredAttempts(): void {
    const cutoff = this.now().getTime() - ATTEMPT_TTL_MS;
    for (const [id, attempt] of this.attempts) {
      if (attempt.createdAt < cutoff) {
        this.attempts.delete(id);
        this.attemptsByState.delete(attempt.state);
      }
    }
  }
}

function scopesFromTokenResponse(tokens: oauth.TokenEndpointResponse): string[] {
  return parseScopes(tokens.scope);
}

function expiresAtFromTokens(tokens: oauth.TokenEndpointResponse, now: Date): string {
  const expiresIn = typeof tokens.expires_in === "number" && Number.isFinite(tokens.expires_in)
    ? tokens.expires_in
    : 3600;
  return new Date(now.getTime() + expiresIn * 1000).toISOString();
}

function earliestRefreshAtFromTokens(tokens: oauth.TokenEndpointResponse): string | null {
  const value = (tokens as oauth.TokenEndpointResponse & { earliest_refresh_at?: unknown }).earliest_refresh_at;
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;
}

function tokenResult(tokens: oauth.TokenEndpointResponse, now: Date): SiwcTokenResult {
  return {
    accessToken: tokens.access_token,
    refreshToken: typeof tokens.refresh_token === "string" ? tokens.refresh_token : null,
    idToken: typeof tokens.id_token === "string" ? tokens.id_token : null,
    tokenType: typeof tokens.token_type === "string" ? tokens.token_type : "Bearer",
    expiresAt: expiresAtFromTokens(tokens, now),
    earliestRefreshAt: earliestRefreshAtFromTokens(tokens),
    scopes: scopesFromTokenResponse(tokens),
  };
}

/**
 * Production transport. Discovery, token exchange and ID-token validation are
 * delegated to oauth4webapi. This path is not exercised by unit tests because
 * the available ChatGPT account is a free plan; the fake transport covers the
 * service behaviour instead.
 */
export function createOAuth4WebApiTransport(input: {
  fetchImpl?: typeof fetch;
  now?: () => Date;
} = {}): SiwcOAuthTransport {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? (() => new Date());
  const httpOptions = { [oauth.customFetch]: fetchImpl };
  let metadataPromise: Promise<oauth.AuthorizationServer> | undefined;

  const metadata = (): Promise<oauth.AuthorizationServer> => {
    metadataPromise ??= oauth.discoveryRequest(new URL(SIWC_DISCOVERY_URL), httpOptions)
      .then((response) => oauth.processDiscoveryResponse(new URL(SIWC_ISSUER), response));
    return metadataPromise;
  };

  return {
    async exchangeCode(exchange) {
      const as = await metadata();
      const client: oauth.Client = { client_id: exchange.clientId };
      const callbackParameters = new URL(exchange.callbackUrl).searchParams;
      const validated = oauth.validateAuthResponse(as, client, callbackParameters, callbackParameters.get("state") ?? undefined);
      const response = await oauth.authorizationCodeGrantRequest(
        as,
        client,
        oauth.None(),
        validated,
        exchange.redirectUri,
        exchange.codeVerifier,
        {
          ...httpOptions,
          additionalParameters: { resource: SIWC_RESOURCE },
        },
      );
      const tokens = await oauth.processAuthorizationCodeResponse(as, client, response, {
        expectedNonce: exchange.nonce,
      });
      const claims = oauth.getValidatedIdTokenClaims(tokens);
      if (!claims?.sub) {
        throw new Error("The ChatGPT identity token did not include a subject.");
      }
      return {
        ...tokenResult(tokens, now()),
        subject: claims.sub,
        email: typeof claims.email === "string" ? claims.email : null,
        issuer: claims.iss,
      };
    },

    async refresh(refresh) {
      const as = await metadata();
      const client: oauth.Client = { client_id: refresh.clientId };
      const response = await oauth.refreshTokenGrantRequest(as, client, oauth.None(), refresh.refreshToken, {
        ...httpOptions,
        additionalParameters: { resource: SIWC_RESOURCE },
      });
      const tokens = await oauth.processRefreshTokenResponse(as, client, response);
      return tokenResult(tokens, now());
    },

    async revoke(revoke) {
      const as = await metadata();
      const client: oauth.Client = { client_id: revoke.clientId };
      const response = await oauth.revocationRequest(as, client, oauth.None(), revoke.refreshToken, {
        ...httpOptions,
        additionalParameters: { token_type_hint: "refresh_token" },
      });
      await oauth.processRevocationResponse(response);
    },
  };
}
