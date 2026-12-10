import { randomUUID } from "node:crypto";
import type { DatabaseHandle } from "../../db.js";
import {
  AGENT_STORE_CRYPTO_VERSION,
  canonicalAgentJson,
  decryptRootAgentRecord,
  encryptRootAgentRecord,
} from "../store-crypto.js";

export const CHATGPT_PLAN_PROVIDER_KIND = "openai-chatgpt-plan" as const;
export const CHATGPT_PLAN_CREDENTIAL_VERSION = 1;
export const SIWC_HOST_ID_STATE_KEY = "ext_agent_host_id";

const CREDENTIAL_RECORD_TYPE = "agent-chatgpt-credential";

export type ChatGptPlanCredentialStatus = "ready" | "expiring" | "reauth_required" | "disconnecting";

/**
 * Why a stored row cannot be used by this build. The id is still reported so
 * the user can delete it; the encrypted content is never exposed.
 */
export type ChatGptPlanCredentialQuarantineReason =
  | "unsupported_version"
  | "unsupported_crypto_version"
  | "unreadable";

export type ChatGptPlanCredentialQuarantine = {
  id: string;
  reason: ChatGptPlanCredentialQuarantineReason;
  /** The payload version when it decrypted but this build does not know it. */
  version: number | null;
};

export type ChatGptPlanCredentialSummary = {
  id: string;
  providerKind: typeof CHATGPT_PLAN_PROVIDER_KIND;
  email: string | null;
  subject: string;
  clientId: string;
  scopes: string[];
  status: ChatGptPlanCredentialStatus;
  expiresAt: string;
  earliestRefreshAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastRefreshedAt: string | null;
  backgroundAutoReplyConsentAt: string | null;
  /** Set when the user asked to disconnect and remote revocation is still pending. */
  disconnectRequestedAt: string | null;
  lastError: { code: string; message: string; at: string } | null;
};

export type ChatGptPlanCredentialSecret = ChatGptPlanCredentialSummary & {
  issuer: string;
  hostId: string;
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  tokenType: string;
};

export type ChatGptPlanCredentialPayload = {
  version: typeof CHATGPT_PLAN_CREDENTIAL_VERSION;
  id: string;
  providerKind: typeof CHATGPT_PLAN_PROVIDER_KIND;
  email: string | null;
  subject: string;
  issuer: string;
  clientId: string;
  hostId: string;
  scopes: string[];
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  tokenType: string;
  expiresAt: string;
  earliestRefreshAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastRefreshedAt: string | null;
  reauthRequired: boolean;
  backgroundAutoReplyConsentAt: string | null;
  disconnectRequestedAt: string | null;
  lastError: { code: string; message: string; at: string } | null;
};

export type CreateChatGptPlanCredentialInput = {
  email: string | null;
  subject: string;
  issuer: string;
  clientId: string;
  hostId: string;
  scopes: string[];
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  tokenType: string;
  expiresAt: string;
  earliestRefreshAt: string | null;
};

export type UpdateChatGptPlanCredentialTokensInput = {
  accessToken: string;
  /** Omitted or null keeps the stored refresh token; a new one replaces it. */
  refreshToken?: string | null;
  /** Omitted or null keeps the stored id token; a new one replaces it. */
  idToken?: string | null;
  tokenType: string;
  expiresAt: string;
  earliestRefreshAt: string | null;
  /** An empty list keeps the stored scopes. */
  scopes?: string[];
  /** Only an explicit sign-in can supersede a pending disconnect. */
  reauthorized?: boolean;
  /** Issued client ID when a legacy dynamic registration is repaired. */
  clientId?: string;
};

export class ChatGptPlanCredentialError extends Error {
  constructor(
    readonly code: "credential_not_found" | "credential_invalid" | "credential_corrupt",
    message: string,
  ) {
    super(message);
    this.name = "ChatGptPlanCredentialError";
  }
}

function requireTimestamp(value: string, name: string): string {
  if (!value || Number.isNaN(Date.parse(value))) {
    throw new ChatGptPlanCredentialError("credential_invalid", `${name} is not a valid timestamp.`);
  }
  return value;
}

function statusFor(payload: ChatGptPlanCredentialPayload, now: number): ChatGptPlanCredentialStatus {
  if (payload.disconnectRequestedAt) return "disconnecting";
  if (payload.reauthRequired) return "reauth_required";
  const expiresAt = Date.parse(payload.expiresAt);
  // Refresh before expiry, never at the edge: five minutes is the same window
  // the OAuth service uses to decide whether a request must refresh first.
  return Number.isFinite(expiresAt) && expiresAt - now <= 5 * 60_000 ? "expiring" : "ready";
}

function summaryOf(payload: ChatGptPlanCredentialPayload, now: number): ChatGptPlanCredentialSummary {
  return {
    id: payload.id,
    providerKind: payload.providerKind,
    email: payload.email,
    subject: payload.subject,
    clientId: payload.clientId,
    scopes: [...payload.scopes],
    status: statusFor(payload, now),
    expiresAt: payload.expiresAt,
    earliestRefreshAt: payload.earliestRefreshAt,
    createdAt: payload.createdAt,
    updatedAt: payload.updatedAt,
    lastRefreshedAt: payload.lastRefreshedAt,
    backgroundAutoReplyConsentAt: payload.backgroundAutoReplyConsentAt,
    disconnectRequestedAt: payload.disconnectRequestedAt,
    lastError: payload.lastError ? { ...payload.lastError } : null,
  };
}

type CredentialRow = {
  credential_id: string;
  provider_kind: string;
  encrypted_payload: string;
  crypto_version: number;
};

/**
 * One parser per payload version. A version this map does not contain is
 * quarantined instead of being guessed at or failing the whole listing.
 */
const credentialPayloadParsers: Record<number, (value: Record<string, unknown>, id: string) => ChatGptPlanCredentialPayload> = {
  1: parseCredentialPayloadV1,
};

function parseCredentialPayloadV1(value: Record<string, unknown>, id: string): ChatGptPlanCredentialPayload {
  const payload = value as Partial<ChatGptPlanCredentialPayload>;
  if (
    payload.version !== CHATGPT_PLAN_CREDENTIAL_VERSION
    || payload.id !== id
    || payload.providerKind !== CHATGPT_PLAN_PROVIDER_KIND
    || typeof payload.subject !== "string"
    || typeof payload.clientId !== "string"
    || typeof payload.hostId !== "string"
    || typeof payload.accessToken !== "string"
    || typeof payload.expiresAt !== "string"
    || !Array.isArray(payload.scopes)
  ) {
    throw new ChatGptPlanCredentialError("credential_corrupt", "ChatGPT credential has an invalid payload.");
  }
  return {
    ...payload,
    // Rows written before disconnect support have no such field.
    disconnectRequestedAt: typeof payload.disconnectRequestedAt === "string" ? payload.disconnectRequestedAt : null,
  } as ChatGptPlanCredentialPayload;
}

/**
 * Encrypted storage for ChatGPT plan credentials.
 *
 * The provider configuration stores only a credential id. Tokens live in this
 * table, encrypted with the device master key and authenticated against the
 * credential id, so a copied row cannot be replayed under another id.
 */
export class ChatGptPlanCredentialStore {
  constructor(
    private readonly db: DatabaseHandle,
    private readonly masterKey: Buffer,
    private readonly now: () => Date = () => new Date(),
  ) {}

  list(): ChatGptPlanCredentialSummary[] {
    return this.scan().items;
  }

  /** Rows this build can see but not use, so the UI can offer deletion. */
  listQuarantined(): ChatGptPlanCredentialQuarantine[] {
    return this.scan().quarantined;
  }

  private scan(): { items: ChatGptPlanCredentialSummary[]; quarantined: ChatGptPlanCredentialQuarantine[] } {
    const rows = this.db.prepare(`
      SELECT credential_id, provider_kind, encrypted_payload, crypto_version
      FROM agent_provider_credentials
      WHERE provider_kind = ?
      ORDER BY updated_at DESC, credential_id ASC
    `).all(CHATGPT_PLAN_PROVIDER_KIND) as CredentialRow[];
    const now = this.now().getTime();
    const items: ChatGptPlanCredentialSummary[] = [];
    const quarantined: ChatGptPlanCredentialQuarantine[] = [];
    for (const row of rows) {
      const inspected = this.inspectRow(row);
      if (inspected.status === "ready") {
        items.push(summaryOf(inspected.payload, now));
      } else {
        quarantined.push({ id: row.credential_id, reason: inspected.reason, version: inspected.version });
      }
    }
    return { items, quarantined };
  }

  get(id: string): ChatGptPlanCredentialSecret | undefined {
    const row = this.db.prepare(`
      SELECT credential_id, provider_kind, encrypted_payload, crypto_version
      FROM agent_provider_credentials
      WHERE credential_id = ? AND provider_kind = ?
    `).get(id, CHATGPT_PLAN_PROVIDER_KIND) as CredentialRow | undefined;
    if (!row) return undefined;
    const payload = this.requirePayloadFromRow(row);
    return {
      ...summaryOf(payload, this.now().getTime()),
      issuer: payload.issuer,
      hostId: payload.hostId,
      accessToken: payload.accessToken,
      refreshToken: payload.refreshToken,
      idToken: payload.idToken,
      tokenType: payload.tokenType,
    };
  }

  create(input: CreateChatGptPlanCredentialInput): ChatGptPlanCredentialSummary {
    const timestamp = this.now().toISOString();
    const payload: ChatGptPlanCredentialPayload = {
      version: CHATGPT_PLAN_CREDENTIAL_VERSION,
      id: randomUUID(),
      providerKind: CHATGPT_PLAN_PROVIDER_KIND,
      email: input.email,
      subject: input.subject,
      issuer: input.issuer,
      clientId: input.clientId,
      hostId: input.hostId,
      scopes: [...input.scopes],
      accessToken: input.accessToken,
      refreshToken: input.refreshToken,
      idToken: input.idToken,
      tokenType: input.tokenType,
      expiresAt: requireTimestamp(input.expiresAt, "expiresAt"),
      earliestRefreshAt: input.earliestRefreshAt ? requireTimestamp(input.earliestRefreshAt, "earliestRefreshAt") : null,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastRefreshedAt: timestamp,
      reauthRequired: false,
      backgroundAutoReplyConsentAt: null,
      disconnectRequestedAt: null,
      lastError: null,
    };
    this.write(payload);
    return summaryOf(payload, this.now().getTime());
  }

  updateTokens(id: string, input: UpdateChatGptPlanCredentialTokensInput): ChatGptPlanCredentialSummary {
    const payload = this.requirePayload(id);
    payload.accessToken = input.accessToken;
    // A token endpoint may omit refresh_token or id_token when it has nothing
    // new to issue. Those are not removals: keep the stored value so the
    // credential stays refreshable and re-authenticable.
    if (typeof input.refreshToken === "string" && input.refreshToken.length > 0) {
      payload.refreshToken = input.refreshToken;
    }
    if (typeof input.idToken === "string" && input.idToken.length > 0) {
      payload.idToken = input.idToken;
    }
    payload.tokenType = input.tokenType;
    payload.expiresAt = requireTimestamp(input.expiresAt, "expiresAt");
    payload.earliestRefreshAt = input.earliestRefreshAt ? requireTimestamp(input.earliestRefreshAt, "earliestRefreshAt") : null;
    if (input.scopes && input.scopes.length > 0) payload.scopes = [...input.scopes];
    payload.reauthRequired = false;
    payload.lastError = null;
    if (input.reauthorized) {
      payload.disconnectRequestedAt = null;
      if (input.clientId && input.clientId !== payload.clientId) {
        payload.clientId = input.clientId;
        payload.refreshToken = input.refreshToken ?? null;
        payload.idToken = input.idToken ?? null;
      }
    }
    payload.lastRefreshedAt = this.now().toISOString();
    payload.updatedAt = payload.lastRefreshedAt;
    this.write(payload);
    return summaryOf(payload, this.now().getTime());
  }

  /**
   * Records a failure that may succeed on retry. Tokens, expiry and the
   * reauthentication flag are deliberately untouched: a transient network
   * error must not force the user through the browser again.
   */
  recordRetryableFailure(id: string, code: string, message: string): ChatGptPlanCredentialSummary {
    const payload = this.requirePayload(id);
    const at = this.now().toISOString();
    payload.lastError = { code, message, at };
    payload.updatedAt = at;
    this.write(payload);
    return summaryOf(payload, this.now().getTime());
  }

  /**
   * First phase of disconnect: stop using the credential locally before the
   * remote revocation is attempted. Tokens are retained so revocation can be
   * retried after a failure.
   */
  markDisconnecting(id: string): ChatGptPlanCredentialSummary {
    const payload = this.requirePayload(id);
    const at = this.now().toISOString();
    payload.disconnectRequestedAt = payload.disconnectRequestedAt ?? at;
    payload.updatedAt = at;
    this.write(payload);
    return summaryOf(payload, this.now().getTime());
  }

  markRevocationFailed(id: string, code: string, message: string): ChatGptPlanCredentialSummary {
    const payload = this.requirePayload(id);
    const at = this.now().toISOString();
    payload.lastError = { code, message, at };
    payload.updatedAt = at;
    this.write(payload);
    return summaryOf(payload, this.now().getTime());
  }

  markReauthRequired(id: string, code: string, message: string): ChatGptPlanCredentialSummary {
    const payload = this.requirePayload(id);
    payload.reauthRequired = true;
    payload.accessToken = "";
    payload.refreshToken = null;
    payload.idToken = null;
    payload.lastError = { code, message, at: this.now().toISOString() };
    payload.updatedAt = payload.lastError.at;
    this.write(payload);
    return summaryOf(payload, this.now().getTime());
  }

  setBackgroundConsent(id: string, enabled: boolean): ChatGptPlanCredentialSummary {
    const payload = this.requirePayload(id);
    payload.backgroundAutoReplyConsentAt = enabled ? this.now().toISOString() : null;
    payload.updatedAt = this.now().toISOString();
    this.write(payload);
    return summaryOf(payload, this.now().getTime());
  }

  delete(id: string): boolean {
    const result = this.db.prepare(`
      DELETE FROM agent_provider_credentials WHERE credential_id = ? AND provider_kind = ?
    `).run(id, CHATGPT_PLAN_PROVIDER_KIND);
    return result.changes > 0;
  }

  /**
   * The same ChatGPT account on the same client registration is one credential,
   * regardless of which sign-in flow reached it. This is the dedupe key used by
   * reconnect and by a second first-time sign-in.
   */
  findByBinding(issuer: string, subject: string, clientId: string): ChatGptPlanCredentialSummary | undefined {
    const rows = this.db.prepare(`
      SELECT credential_id, provider_kind, encrypted_payload, crypto_version
      FROM agent_provider_credentials
      WHERE provider_kind = ?
      ORDER BY updated_at DESC, credential_id ASC
    `).all(CHATGPT_PLAN_PROVIDER_KIND) as CredentialRow[];
    for (const row of rows) {
      const inspected = this.inspectRow(row);
      if (
        inspected.status === "ready"
        && !inspected.payload.disconnectRequestedAt
        && inspected.payload.issuer === issuer
        && inspected.payload.subject === subject
        && inspected.payload.clientId === clientId
      ) {
        return summaryOf(inspected.payload, this.now().getTime());
      }
    }
    return undefined;
  }

  /** Deletes a row this build cannot read. Healthy rows must use disconnect. */
  deleteQuarantined(id: string): boolean {
    const row = this.db.prepare(`
      SELECT credential_id, provider_kind, encrypted_payload, crypto_version
      FROM agent_provider_credentials
      WHERE credential_id = ? AND provider_kind = ?
    `).get(id, CHATGPT_PLAN_PROVIDER_KIND) as CredentialRow | undefined;
    if (!row) return false;
    if (this.inspectRow(row).status === "ready") {
      throw new ChatGptPlanCredentialError("credential_invalid", "Only unreadable credentials can be deleted this way.");
    }
    return this.delete(id);
  }

  /**
   * The host id is opaque and installation-wide. Every account registration on
   * this machine sends the same value; it is not a credential and carries no
   * account identity.
   */
  getOrCreateHostId(): string {
    const row = this.db.prepare(`
      SELECT state_value FROM agent_siwc_state WHERE state_key = ?
    `).get(SIWC_HOST_ID_STATE_KEY) as { state_value: string } | undefined;
    if (row?.state_value) return row.state_value;
    const value = `urn:uuid:${randomUUID()}`;
    this.db.prepare(`
      INSERT INTO agent_siwc_state (state_key, state_value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(state_key) DO NOTHING
    `).run(SIWC_HOST_ID_STATE_KEY, value, this.now().toISOString());
    const stored = this.db.prepare(`
      SELECT state_value FROM agent_siwc_state WHERE state_key = ?
    `).get(SIWC_HOST_ID_STATE_KEY) as { state_value: string } | undefined;
    if (!stored?.state_value) throw new ChatGptPlanCredentialError("credential_corrupt", "ChatGPT agent host id could not be stored.");
    return stored.state_value;
  }

  private requirePayload(id: string): ChatGptPlanCredentialPayload {
    const row = this.db.prepare(`
      SELECT credential_id, provider_kind, encrypted_payload, crypto_version
      FROM agent_provider_credentials
      WHERE credential_id = ? AND provider_kind = ?
    `).get(id, CHATGPT_PLAN_PROVIDER_KIND) as CredentialRow | undefined;
    if (!row) throw new ChatGptPlanCredentialError("credential_not_found", "ChatGPT credential was not found.");
    return this.requirePayloadFromRow(row);
  }

  private requirePayloadFromRow(row: CredentialRow): ChatGptPlanCredentialPayload {
    const inspected = this.inspectRow(row);
    if (inspected.status === "ready") return inspected.payload;
    throw new ChatGptPlanCredentialError(
      inspected.reason === "unreadable" ? "credential_corrupt" : "credential_invalid",
      "ChatGPT credential cannot be read by this build.",
    );
  }

  private inspectRow(
    row: CredentialRow,
  ): { status: "ready"; payload: ChatGptPlanCredentialPayload }
    | { status: "quarantined"; reason: ChatGptPlanCredentialQuarantineReason; version: number | null } {
    if (row.crypto_version !== AGENT_STORE_CRYPTO_VERSION) {
      return { status: "quarantined", reason: "unsupported_crypto_version", version: null };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(decryptRootAgentRecord(this.masterKey, CREDENTIAL_RECORD_TYPE, row.credential_id, row.encrypted_payload)) as unknown;
    } catch {
      return { status: "quarantined", reason: "unreadable", version: null };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "quarantined", reason: "unreadable", version: null };
    }
    const value = parsed as Record<string, unknown>;
    const version = typeof value.version === "number" ? value.version : null;
    const parser = version === null ? undefined : credentialPayloadParsers[version];
    if (!parser) return { status: "quarantined", reason: "unsupported_version", version };
    try {
      return { status: "ready", payload: parser(value, row.credential_id) };
    } catch {
      return { status: "quarantined", reason: "unreadable", version };
    }
  }

  private write(payload: ChatGptPlanCredentialPayload): void {
    if (payload.providerKind !== CHATGPT_PLAN_PROVIDER_KIND) {
      throw new ChatGptPlanCredentialError("credential_invalid", "ChatGPT credential has an unsupported provider kind.");
    }
    const encrypted = encryptRootAgentRecord(
      this.masterKey,
      CREDENTIAL_RECORD_TYPE,
      payload.id,
      canonicalAgentJson(payload),
    );
    this.db.prepare(`
      INSERT INTO agent_provider_credentials (
        credential_id, provider_kind, encrypted_payload, crypto_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(credential_id) DO UPDATE SET
        provider_kind = excluded.provider_kind,
        encrypted_payload = excluded.encrypted_payload,
        crypto_version = excluded.crypto_version,
        updated_at = excluded.updated_at
    `).run(
      payload.id,
      payload.providerKind,
      encrypted,
      AGENT_STORE_CRYPTO_VERSION,
      payload.createdAt,
      payload.updatedAt,
    );
  }
}
