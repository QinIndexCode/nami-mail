import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as oauth from "oauth4webapi";
import {
  type ChatGptPlanCredentialQuarantine,
  type ChatGptPlanCredentialStore,
  type ChatGptPlanCredentialSecret,
  type ChatGptPlanCredentialSummary,
} from "./credential-store.js";

export const SIWC_ISSUER = "https://auth.openai.com";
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
  | "identity_mismatch"
  | "plan_not_granted"
  | "credential_not_found"
  | "credential_changed"
  | "background_consent_required"
  | "no_refresh_token"
  | "reauth_required"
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
    state: string;
    nonce: string;
    hostId: string;
  }): Promise<SiwcExchangeResult>;
  refresh(input: {
    clientId: string;
    subject: string;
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

type DisconnectResult = { revokedRemote: boolean; item?: ChatGptPlanCredentialSummary };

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

/**
 * OAuth error codes that mean the stored grant is gone: retrying cannot help
 * and the user must authorize this account again. Everything else — network
 * failures, timeouts, 5xx responses — is treated as retryable.
 */
const REAUTHORIZATION_ERROR_CODES = new Set([
  "invalid_grant",
  "invalid_client",
  "invalid_token",
  "unauthorized_client",
  "consent_required",
  "login_required",
]);

function oauthErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const direct = (error as { error?: unknown }).error;
  if (typeof direct === "string") return direct;
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const nested = (cause as { error?: unknown }).error;
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

function requiresReauthorization(error: unknown): boolean {
  if (error instanceof SiwcOAuthError && error.code === "identity_mismatch") return true;
  const code = oauthErrorCode(error);
  if (code && REAUTHORIZATION_ERROR_CODES.has(code)) return true;
  if (!error || typeof error !== "object") return false;
  // A 401/403 from the token endpoint is a rejected grant, not a transient
  // outage; treating it as retryable would keep an unusable token forever.
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403;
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
  private readonly refreshesInFlight = new Map<string, { controller: AbortController; result: Promise<ChatGptPlanCredentialSummary> }>();
  private readonly disconnectsInFlight = new Map<string, { controller: AbortController; result: Promise<DisconnectResult> }>();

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
      agentNameHint: clientId === SIWC_DYNAMIC_CLIENT_ID ? SIWC_AGENT_NAME : null,
      idTokenHint: clientId === SIWC_DYNAMIC_CLIENT_ID ? null : existing?.idToken ?? null,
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
    const callbackClientId = url.searchParams.get("client_id")?.trim();
    const registering = attempt.clientId === SIWC_DYNAMIC_CLIENT_ID;
    if ((registering && (!callbackClientId || callbackClientId === SIWC_DYNAMIC_CLIENT_ID))
      || (!registering && callbackClientId && callbackClientId !== attempt.clientId)) {
      const message = "The ChatGPT callback did not identify the expected client registration.";
      this.fail(attempt, "identity_invalid", message);
      throw new SiwcOAuthError("identity_invalid", message);
    }
    const issuedClientId = callbackClientId || attempt.clientId;

    let exchanged: SiwcExchangeResult;
    try {
      exchanged = await this.transport.exchangeCode({
        clientId: issuedClientId,
        callbackUrl,
        redirectUri: attempt.redirectUri,
        codeVerifier: attempt.codeVerifier,
        state: attempt.state,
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

    let credentialId: string | null;
    if (attempt.credentialId) {
      const existing = this.store.get(attempt.credentialId);
      if (!existing) {
        this.fail(attempt, "credential_not_found", "The ChatGPT credential being reconnected no longer exists.");
        throw new SiwcOAuthError("credential_not_found", "The ChatGPT credential being reconnected no longer exists.");
      }
      // Reconnect must land on the same account. Otherwise a user who signs in
      // with a different ChatGPT account would silently rewrite the old row.
      if (existing.issuer !== exchanged.issuer || existing.subject !== exchanged.subject) {
        const message = "The authorized ChatGPT account does not match the credential being reconnected.";
        this.fail(attempt, "identity_mismatch", message);
        throw new SiwcOAuthError("identity_mismatch", message);
      }
      credentialId = existing.id;
    } else {
      // The same account on the same client registration is one credential,
      // even when it arrives through a fresh sign-in.
      credentialId = this.store.findByBinding(exchanged.issuer, exchanged.subject, issuedClientId)?.id ?? null;
    }

    try {
      const credential = credentialId
        ? this.store.updateTokens(credentialId, {
          accessToken: exchanged.accessToken,
          refreshToken: exchanged.refreshToken,
          idToken: exchanged.idToken,
          tokenType: exchanged.tokenType,
          expiresAt: exchanged.expiresAt,
          earliestRefreshAt: exchanged.earliestRefreshAt,
          scopes: exchanged.scopes,
          reauthorized: true,
          clientId: issuedClientId,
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
      const pendingDisconnect = this.disconnectsInFlight.get(credential.id);
      if (pendingDisconnect) {
        pendingDisconnect.controller.abort(new SiwcOAuthError("credential_changed", "The ChatGPT account was reconnected during disconnect."));
        this.disconnectsInFlight.delete(credential.id);
      }
      const pendingRefresh = this.refreshesInFlight.get(credential.id);
      if (pendingRefresh) {
        pendingRefresh.controller.abort(new SiwcOAuthError("credential_changed", "The ChatGPT account was reconnected during refresh."));
        this.refreshesInFlight.delete(credential.id);
      }
      attempt.result = { status: "completed", credentialId: credential.id, email: credential.email };
      return { credentialId: credential.id, email: credential.email };
    } catch (error) {
      const message = error instanceof Error ? error.message : "The ChatGPT credential could not be stored.";
      this.fail(attempt, "token_exchange_failed", message);
      throw new SiwcOAuthError("token_exchange_failed", message);
    }
  }

  /**
   * Refreshes one credential at most once at a time. Concurrent callers share
   * the same request; a second network round trip would race the stored token
   * rotation and could invalidate the credential.
   */
  async refresh(credentialId: string): Promise<ChatGptPlanCredentialSummary> {
    const pending = this.refreshesInFlight.get(credentialId);
    if (pending) return pending.result;
    const controller = new AbortController();
    const operation = { controller, result: this.performRefresh(credentialId, controller.signal) };
    this.refreshesInFlight.set(credentialId, operation);
    try {
      return await operation.result;
    } finally {
      if (this.refreshesInFlight.get(credentialId) === operation) this.refreshesInFlight.delete(credentialId);
    }
  }

  /**
   * Earliest instant at which a refresh should be attempted. The server's
   * earliest_refresh_at is a floor; otherwise refresh five minutes before the
   * access token expires.
   */
  refreshDueAt(credential: Pick<ChatGptPlanCredentialSummary, "expiresAt" | "earliestRefreshAt">): number {
    const expiresAt = Date.parse(credential.expiresAt);
    const beforeExpiry = Number.isFinite(expiresAt) ? expiresAt - 5 * 60_000 : 0;
    const earliest = credential.earliestRefreshAt ? Date.parse(credential.earliestRefreshAt) : Number.NEGATIVE_INFINITY;
    return Math.max(beforeExpiry, Number.isFinite(earliest) ? earliest : Number.NEGATIVE_INFINITY);
  }

  /** Scheduler entry point: skips credentials that are not due yet. */
  async refreshIfDue(credentialId: string): Promise<ChatGptPlanCredentialSummary | undefined> {
    const credential = this.requireCredential(credentialId);
    if (credential.status === "reauth_required" || credential.status === "disconnecting") return undefined;
    if (this.now().getTime() < this.refreshDueAt(credential)) return undefined;
    return this.refresh(credentialId);
  }

  /** Resolves a credential for a server-side request to the fixed OpenAI endpoint. */
  async accessTokenForRequest(credentialId: string, mode: "interactive" | "background"): Promise<string> {
    const credential = this.requireRequestCredential(credentialId, mode);
    if (credential.refreshToken) {
      try {
        await this.refreshIfDue(credentialId);
      } catch (error) {
        // A temporary transport failure can leave a still-valid token usable.
        if (!(error instanceof SiwcOAuthError && error.code === "refresh_failed"
          && Date.parse(credential.expiresAt) > this.now().getTime())) throw error;
      }
    }
    const active = this.requireRequestCredential(credentialId, mode);
    if (Date.parse(active.expiresAt) <= this.now().getTime()) {
      if (!active.refreshToken) this.store.markReauthRequired(credentialId, "no_refresh_token", "Reconnect to refresh this ChatGPT account.");
      throw new SiwcOAuthError("reauth_required", "The ChatGPT access token has expired. Reconnect or try again after refresh.");
    }
    return active.accessToken;
  }

  private requireRequestCredential(credentialId: string, mode: "interactive" | "background") {
    const credential = this.requireCredential(credentialId);
    if (credential.status === "reauth_required" || credential.status === "disconnecting" || credential.clientId === SIWC_DYNAMIC_CLIENT_ID) {
      throw new SiwcOAuthError("reauth_required", "Reconnect this ChatGPT account before using it.");
    }
    if (mode === "background" && !credential.backgroundAutoReplyConsentAt) {
      throw new SiwcOAuthError("background_consent_required", "Background use requires consent for this ChatGPT account.");
    }
    return credential;
  }

  private async performRefresh(credentialId: string, signal: AbortSignal): Promise<ChatGptPlanCredentialSummary> {
    const credential = this.requireCredential(credentialId);
    if (credential.status === "disconnecting") {
      throw new SiwcOAuthError("reauth_required", "The ChatGPT credential is being disconnected.", false);
    }
    if (!credential.refreshToken) {
      this.store.markReauthRequired(credentialId, "no_refresh_token", "The ChatGPT credential has no refresh token.");
      throw new SiwcOAuthError("no_refresh_token", "The ChatGPT credential has no refresh token.");
    }
    let refreshed: SiwcTokenResult;
    try {
      refreshed = await this.transport.refresh({
        clientId: credential.clientId,
        subject: credential.subject,
        refreshToken: credential.refreshToken,
        hostId: credential.hostId,
      });
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : "The ChatGPT token refresh failed.";
      if (requiresReauthorization(error)) {
        this.store.markReauthRequired(credentialId, "reauth_required", message);
        throw new SiwcOAuthError("reauth_required", message, false);
      }
      // Keep the tokens: a transient failure must not force the user through
      // the browser again. The error is visible and the next tick retries.
      this.store.recordRetryableFailure(credentialId, "refresh_failed", message);
      throw new SiwcOAuthError("refresh_failed", message, true);
    }
    signal.throwIfAborted();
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
      scopes: refreshed.scopes,
    });
  }

  /**
   * Two-phase disconnect. The local row is marked unusable before the network
   * call; if revocation fails, the row stays marked so the operation can be
   * retried and the UI can report `revokedRemote: false`.
   */
  async disconnect(credentialId: string): Promise<DisconnectResult> {
    const pending = this.disconnectsInFlight.get(credentialId);
    if (pending) return pending.result;
    const controller = new AbortController();
    const result = this.performDisconnect(credentialId, controller.signal);
    this.disconnectsInFlight.set(credentialId, { controller, result });
    try {
      return await result;
    } finally {
      if (this.disconnectsInFlight.get(credentialId)?.controller === controller) {
        this.disconnectsInFlight.delete(credentialId);
      }
    }
  }

  private async performDisconnect(credentialId: string, signal: AbortSignal): Promise<DisconnectResult> {
    let credential = this.requireCredential(credentialId);
    this.store.markDisconnecting(credentialId);
    const pendingRefresh = this.refreshesInFlight.get(credentialId);
    if (pendingRefresh) {
      // A refresh already sent may rotate the token. Revoke the stored token
      // after it settles, while keeping the credential unusable locally.
      await pendingRefresh.result.catch(() => undefined);
      signal.throwIfAborted();
      credential = this.requireCredential(credentialId);
    }
    if (!credential.refreshToken) {
      // Nothing exists remotely that this installation could revoke.
      this.store.delete(credentialId);
      return { revokedRemote: true };
    }
    try {
      await this.transport.revoke({ clientId: credential.clientId, refreshToken: credential.refreshToken });
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : "The remote ChatGPT token revocation failed.";
      const item = this.store.markRevocationFailed(credentialId, "revoke_failed", message);
      return { revokedRemote: false, item };
    }
    signal.throwIfAborted();
    this.store.delete(credentialId);
    return { revokedRemote: true };
  }

  /** Deletes a row this build cannot read; healthy credentials use disconnect. */
  deleteQuarantined(credentialId: string): boolean {
    return this.store.deleteQuarantined(credentialId);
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
 * delegated to oauth4webapi. Tests can inject fetch without a ChatGPT account.
 */
export function createOAuth4WebApiTransport(input: {
  fetchImpl?: typeof fetch;
  now?: () => Date;
} = {}): SiwcOAuthTransport {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? (() => new Date());
  const httpOptions = { [oauth.customFetch]: fetchImpl, signal: () => AbortSignal.timeout(30_000) };
  let metadataPromise: Promise<oauth.AuthorizationServer> | undefined;

  const metadata = (): Promise<oauth.AuthorizationServer> => {
    const issuer = new URL(SIWC_ISSUER);
    metadataPromise ??= oauth.discoveryRequest(issuer, httpOptions)
      .then((response) => oauth.processDiscoveryResponse(issuer, response))
      .catch((error: unknown) => {
        metadataPromise = undefined;
        throw error;
      });
    return metadataPromise;
  };

  return {
    async exchangeCode(exchange) {
      const as = await metadata();
      const client: oauth.Client = { client_id: exchange.clientId };
      const callbackParameters = new URL(exchange.callbackUrl).searchParams;
      const validated = oauth.validateAuthResponse(as, client, callbackParameters, exchange.state);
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
      // oauth4webapi checks claims during processing. The signature against
      // the issuer's JWKS is a separate step for token endpoint responses.
      await oauth.validateApplicationLevelSignature(as, response, httpOptions);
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
      if (tokens.id_token) {
        await oauth.validateApplicationLevelSignature(as, response, httpOptions);
        if (oauth.getValidatedIdTokenClaims(tokens)?.sub !== refresh.subject) {
          throw new SiwcOAuthError("identity_mismatch", "The renewed ChatGPT identity does not match this account.");
        }
      }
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
