import { createHash } from "node:crypto";
import type { OutboundSubmission } from "@nami/agent-contracts";
import { SMTP_FAILURE_PHASES, type SmtpFailurePhase } from "./mail.js";

export type OutboundSubmissionRequest = {
  to: string[];
  cc?: string[];
  bcc?: string[];
  inReplyTo?: string;
  references?: string[];
  subject: string;
  text: string;
  html?: string;
  discardDraftId?: string;
  attachmentTokens: string[];
};

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`Stored outbound submission ${field} is invalid.`);
  }
  return value;
}

export function nullableString(value: unknown, field: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`Stored outbound submission ${field} is invalid.`);
  return value;
}

export function normalizeStoredRequest(value: unknown): OutboundSubmissionRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Stored outbound submission request is invalid.");
  }
  const item = value as Record<string, unknown>;
  if (typeof item.subject !== "string" || typeof item.text !== "string") {
    throw new Error("Stored outbound submission request is invalid.");
  }
  return {
    to: stringArray(item.to, "recipients"),
    cc: stringArray(item.cc ?? [], "Cc recipients"),
    ...(item.bcc === undefined ? {} : { bcc: stringArray(item.bcc, "Bcc recipients") }),
    ...(nullableString(item.inReplyTo, "In-Reply-To") !== undefined ? { inReplyTo: item.inReplyTo as string } : {}),
    references: stringArray(item.references ?? [], "References"),
    subject: item.subject,
    text: item.text,
    ...(nullableString(item.html, "HTML") !== undefined ? { html: item.html as string } : {}),
    ...(nullableString(item.discardDraftId, "draft ID") !== undefined ? { discardDraftId: item.discardDraftId as string } : {}),
    attachmentTokens: stringArray(item.attachmentTokens, "attachment tokens"),
  };
}

/**
 * Auxiliary Sent-folder verification conclusion (F). Lives only inside the
 * encrypted details JSON and is intentionally separate from the
 * deliveryStatus state machine: `found` additionally advances the status via
 * markSubmissionConfirmed, while absent/unavailable never change it.
 */
export const SUBMISSION_VERIFICATION_STATES = ["unchecked", "found", "absent", "unavailable"] as const;
export type SubmissionVerificationState = (typeof SUBMISSION_VERIFICATION_STATES)[number];

export type SubmissionVerificationDetails = {
  state: SubmissionVerificationState;
  checkedAt: string | null;
  attempts: number;
  lastErrorCode: string | null;
};

/**
 * Safe SMTP failure-stage diagnostic (A). Every field is a normalized code or
 * whitelisted token; raw server/error text never enters this structure.
 */
export type SubmissionFailurePhase = SmtpFailurePhase;

export type SubmissionFailureDiagnostic = {
  code: string;
  smtpCommand?: string;
  phase?: SubmissionFailurePhase;
};

export function canonicalRequest(request: OutboundSubmissionRequest): string {
  // Keep a stable, explicit field order. It is a fingerprint only; the full
  // request is retained separately so interrupted submissions remain auditable.
  return JSON.stringify({
    to: request.to,
    cc: request.cc ?? [],
    ...(request.bcc?.length ? { bcc: request.bcc } : {}),
    inReplyTo: request.inReplyTo ?? null,
    references: request.references ?? [],
    subject: request.subject,
    text: request.text,
    html: request.html ?? null,
    discardDraftId: request.discardDraftId ?? null,
    attachmentTokens: request.attachmentTokens,
  });
}

export function legacyRequestFingerprint(request: OutboundSubmissionRequest): string {
  return createHash("sha256").update(canonicalRequest(request), "utf8").digest("hex");
}

export type SubmissionDetails = {
  rfcMessageId: string;
  errorMessage: string | null;
  providerMessageId: string | null;
  postSubmitWarning: string | null;
  recipientDelivery?: OutboundSubmission["recipientDelivery"];
  verification?: SubmissionVerificationDetails;
  diagnostic?: SubmissionFailureDiagnostic;
};

const STORED_ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{1,47}$/;
const STORED_SMTP_COMMAND_PATTERN = /^(?:CONN|GREET|EHLO|HELO|STARTTLS|AUTH|MAIL FROM|RCPT TO|DATA|RSET|QUIT)$/;

/**
 * Parses the auxiliary verification block. Any malformed/unknown value is
 * dropped to `undefined` rather than throwing: legacy or partially written
 * rows must remain readable (a throw here makes the whole submission vanish
 * from the ledger).
 */
export function normalizeVerification(value: unknown): SubmissionVerificationDetails | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.state !== "string" || !(SUBMISSION_VERIFICATION_STATES as readonly string[]).includes(item.state)) {
    return undefined;
  }
  const attempts = typeof item.attempts === "number" && Number.isInteger(item.attempts) && item.attempts >= 0 && item.attempts <= 100
    ? item.attempts
    : 0;
  const checkedAt = typeof item.checkedAt === "string" && Number.isFinite(Date.parse(item.checkedAt)) ? item.checkedAt : null;
  const lastErrorCode = typeof item.lastErrorCode === "string" && STORED_ERROR_CODE_PATTERN.test(item.lastErrorCode)
    ? item.lastErrorCode
    : null;
  return { state: item.state as SubmissionVerificationState, checkedAt, attempts, lastErrorCode };
}

/** Parses the auxiliary diagnostic block with strict whitelists; never throws. */
export function normalizeDiagnostic(value: unknown): SubmissionFailureDiagnostic | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.code !== "string" || !STORED_ERROR_CODE_PATTERN.test(item.code)) return undefined;
  const diagnostic: SubmissionFailureDiagnostic = { code: item.code };
  if (typeof item.smtpCommand === "string" && STORED_SMTP_COMMAND_PATTERN.test(item.smtpCommand)) {
    diagnostic.smtpCommand = item.smtpCommand;
  }
  if (typeof item.phase === "string" && (SMTP_FAILURE_PHASES as readonly string[]).includes(item.phase)) {
    diagnostic.phase = item.phase as SubmissionFailurePhase;
  }
  return diagnostic;
}
