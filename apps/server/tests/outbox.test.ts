import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseHandle } from "../src/db.js";
import { deriveEncryptionKey, encryptTextEnvelope } from "../src/crypto.js";
import {
  SubmissionConflictError,
  confirmSubmissionsInSent,
  deliveryFailureStatus,
  markSubmissionConfirmed,
  markSubmissionSubmitted,
  markSubmissionUnknownDelivery,
  migrateOutboundSubmissionStorage,
  prepareSubmission,
  recordSubmissionVerification,
  recoverInterruptedSubmissions,
  setSubmissionPostSubmitWarning,
  startSubmission,
  submissionFailureDiagnosticForId,
  submissionForId,
  submissionRequestForId,
  submissionVerificationForId,
} from "../src/outbox.js";
import { mailFailureDiagnostic } from "../src/mail.js";

const request = {
  to: ["recipient@example.com"],
  subject: "Status update",
  text: "The latest details are attached.",
  attachmentTokens: [],
};
const migrationTestTimeoutMs = 30_000;

function insertAccount(db: DatabaseHandle): void {
  db.prepare(`
    INSERT INTO accounts (
      id, email, provider, provider_name, encrypted_password,
      imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
      username_mode, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    "account-1", "sender@example.com", "custom", "Demo", "encrypted",
    "imap.example.com", 993, 1, "smtp.example.com", 465, 1,
    "email", "connected", new Date().toISOString(),
  );
}

// Flips the final envelope byte, so authenticated decryption always fails
// (re-encoding one base64url character can silently decode to the same bytes).
function flipSubmissionEnvelopeByte(
  db: DatabaseHandle,
  id: string,
  column: "request_json" | "encrypted_details",
): void {
  const row = db.prepare(`SELECT ${column} AS envelope FROM outbound_submissions WHERE id = ?`).get(id) as { envelope: string };
  const envelope = Buffer.from(row.envelope.slice("nami-v1.".length), "base64url");
  envelope[envelope.length - 1] = envelope[envelope.length - 1]! ^ 1;
  db.prepare(`UPDATE outbound_submissions SET ${column} = ? WHERE id = ?`)
    .run(`nami-v1.${envelope.toString("base64url")}`, id);
}

function insertBulkLegacySubmission(db: DatabaseHandle, index: number): void {
  const id = `bulk-${String(index).padStart(3, "0")}`;
  const requestJson = JSON.stringify({
    to: [`recipient-${index}@example.com`], cc: [], inReplyTo: null, references: [],
    subject: `Subject ${index}`, text: `Body ${index}`, html: null, discardDraftId: null, attachmentTokens: [],
  });
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO outbound_submissions (
      id, account_id, idempotency_key, request_fingerprint, rfc_message_id, request_json,
      status, error_code, error_message, provider_message_id, post_submit_warning,
      submitted_at, confirmed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, "account-1", `sub_bulk_${index}`, createHash("sha256").update(requestJson, "utf8").digest("hex"),
    `<bulk-${index}@example.com>`, requestJson, "failed", "smtp_rejected",
    `Recipient ${index} rejected`, `provider-${index}`, `Warning ${index}`, null, null, now, now,
  );
}

describe("durable outbound submissions", () => {
  let db: DatabaseHandle;
  let masterKey: Buffer;
  const temporaryDirectories: string[] = [];

  beforeEach(() => {
    db = openDatabase(":memory:");
    masterKey = randomBytes(32);
    insertAccount(db);
  });

  afterEach(() => {
    db.close();
    for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  it.each([
    ["ETIMEDOUT", "socket timed out"],
    ["ECONNRESET", "socket hang up"],
  ])("keeps Nodemailer %s CONN failures in the unknown-delivery state", (code, message) => {
    const error = Object.assign(new Error(message), { code, command: "CONN" });
    expect(deliveryFailureStatus(error)).toBe("unknown_delivery");
  });

  it.each([
    Object.assign(new Error("Stored account credential could not be authenticated."), { code: "local_data_invalid" }),
    Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", command: "CONN" }),
    Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND", command: "CONN" }),
    Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED", command: "CONN" }),
    Object.assign(new Error("Invalid login"), { code: "EAUTH", command: "AUTH" }),
    Object.assign(new Error("Mailbox unavailable"), { responseCode: 550, command: "RCPT TO" }),
  ])("keeps an explicit pre-acceptance failure safely retryable", (error) => {
    expect(deliveryFailureStatus(error)).toBe("failed");
  });

  it("never lets an unknown-delivery write downgrade a submitted or confirmed row", () => {
    const { submission } = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      request,
    });
    markSubmissionSubmitted(db, masterKey, submission.id, "<sent-1@example.com>");

    // The record-failed path is the reachable case: `markSubmissionSubmitted`
    // commits before it re-reads, so a read-back failure lands in the fallback
    // even though the mailbox already says "sent".
    const afterFailure = markSubmissionUnknownDelivery(db, masterKey, submission.id, "submission_record_failed", "record write failed");
    expect(afterFailure.deliveryStatus).toBe("submitted");

    markSubmissionConfirmed(db, masterKey, submission.id);
    const afterConfirm = markSubmissionUnknownDelivery(db, masterKey, submission.id, "smtp_attempt_unconfirmed", "still unknown");
    expect(afterConfirm.deliveryStatus).toBe("confirmed");
  });

  it("reuses one RFC Message-ID for an idempotent request and never restarts an unknown delivery", () => {
    const first = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_repeatable",
      request,
    });
    expect(first.created).toBe(true);
    expect(first.submission.messageId).toMatch(/^<[0-9a-f-]+@example\.com>$/);

    expect(startSubmission(db, masterKey, first.submission.id)).toMatchObject({ shouldAttempt: true });
    markSubmissionUnknownDelivery(db, masterKey, first.submission.id, "timeout", "Delivery could not be confirmed.");

    const repeated = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_repeatable",
      request,
    });
    expect(repeated).toMatchObject({ created: false });
    expect(repeated.submission.messageId).toBe(first.submission.messageId);
    expect(startSubmission(db, masterKey, first.submission.id)).toMatchObject({ shouldAttempt: false });
  });

  it("rejects reusing an idempotency key for different content", () => {
    prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_conflict",
      request,
    });

    expect(() => prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_conflict",
      request: { ...request, text: "Different message body" },
    })).toThrow(SubmissionConflictError);
  });

  it("recovers a process-interrupted SMTP attempt as unknown delivery", () => {
    const prepared = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_interrupted",
      request,
    });
    startSubmission(db, masterKey, prepared.submission.id);

    expect(recoverInterruptedSubmissions(db, masterKey)).toBe(1);
    expect(submissionForId(db, masterKey, prepared.submission.id)).toMatchObject({
      deliveryStatus: "unknown_delivery",
      errorCode: "submission_interrupted",
    });
  });

  it("confirms SMTP-accepted submissions only after the exact Message-ID appears in Sent", () => {
    const prepared = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_sent_confirmation",
      request,
    });
    markSubmissionSubmitted(db, masterKey, prepared.submission.id, prepared.submission.messageId);
    expect(confirmSubmissionsInSent(db, masterKey, "account-1")).toBe(0);

    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)")
      .run("account-1", "Sent", "Sent", "\\Sent");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, message_id, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "sent-1", "account-1", "Sent", 1, prepared.submission.messageId, "Status update", "", "sender@example.com", "[]",
      now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );

    expect(confirmSubmissionsInSent(db, masterKey, "account-1")).toBe(1);
    expect(submissionForId(db, masterKey, prepared.submission.id)).toMatchObject({ deliveryStatus: "confirmed" });
  });

  it("clears an earlier uncertain-delivery diagnostic after Sent independently confirms the exact message", () => {
    const prepared = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_unknown_then_sent",
      request,
    });
    markSubmissionUnknownDelivery(db, masterKey, prepared.submission.id, "timeout", "SMTP response was lost.");
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)")
      .run("account-1", "Sent", "Sent", "\\Sent");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, message_id, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "sent-unknown", "account-1", "Sent", 2, prepared.submission.messageId, "Status update", "", "sender@example.com", "[]",
      now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );

    expect(confirmSubmissionsInSent(db, masterKey, "account-1")).toBe(1);
    expect(submissionForId(db, masterKey, prepared.submission.id)).toMatchObject({
      deliveryStatus: "confirmed",
      errorCode: null,
      errorMessage: null,
      confirmedAt: expect.any(String),
    });
  });

  it("encrypts request, Message-ID, provider diagnostics, and warnings while preserving the DTO", () => {
    const sensitiveRequest = {
      ...request,
      to: ["recipient-canary@example.com"],
      subject: "SUBJECT-CANARY-2f5e4c2d",
      text: "BODY-CANARY-7a19d9f5",
    };
    const prepared = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_encrypted",
      request: sensitiveRequest,
    });
    markSubmissionUnknownDelivery(
      db,
      masterKey,
      prepared.submission.id,
      "smtp_rejected",
      "Recipient recipient-canary@example.com was rejected",
    );
    setSubmissionPostSubmitWarning(db, masterKey, prepared.submission.id, "Draft SUBJECT-CANARY-2f5e4c2d could not be removed");

    const row = db.prepare("SELECT * FROM outbound_submissions WHERE id = ?").get(prepared.submission.id) as Record<string, unknown>;
    expect(row).toMatchObject({
      error_message: null,
      provider_message_id: null,
      post_submit_warning: null,
      crypto_version: 1,
    });
    expect(String(row.request_json)).toMatch(/^nami-v1\./);
    expect(String(row.encrypted_details)).toMatch(/^nami-v1\./);
    expect(String(row.request_fingerprint)).toMatch(/^h1\./);
    expect(String(row.rfc_message_id)).toMatch(/^h1\./);
    const stored = JSON.stringify(row);
    for (const canary of [
      "recipient-canary@example.com",
      "SUBJECT-CANARY-2f5e4c2d",
      "BODY-CANARY-7a19d9f5",
    ]) expect(stored).not.toContain(canary);

    expect(submissionRequestForId(db, masterKey, prepared.submission.id)).toEqual({
      ...sensitiveRequest,
      cc: [],
      references: [],
    });
    expect(submissionForId(db, masterKey, prepared.submission.id)).toMatchObject({
      messageId: prepared.submission.messageId,
      errorMessage: "Recipient recipient-canary@example.com was rejected",
      postSubmitWarning: "Draft SUBJECT-CANARY-2f5e4c2d could not be removed",
    });
    expect(() => submissionForId(db, randomBytes(32), prepared.submission.id)).toThrow();

    const encryptedDetails = String(row.encrypted_details);
    const tamperedEnvelope = Buffer.from(encryptedDetails.slice("nami-v1.".length), "base64url");
    tamperedEnvelope[tamperedEnvelope.length - 1] = tamperedEnvelope[tamperedEnvelope.length - 1]! ^ 1;
    db.prepare("UPDATE outbound_submissions SET encrypted_details = ? WHERE id = ?")
      .run(`nami-v1.${tamperedEnvelope.toString("base64url")}`, prepared.submission.id);
    expect(() => submissionForId(db, masterKey, prepared.submission.id)).toThrow();
  });

  it("migrates legacy plaintext rows and upgrades their SHA-256 fingerprint without breaking idempotency", () => {
    const legacyMessageId = "<legacy-outbox@example.com>";
    const requestJson = JSON.stringify({
      to: request.to,
      cc: [],
      inReplyTo: null,
      references: [],
      subject: request.subject,
      text: request.text,
      html: null,
      discardDraftId: null,
      attachmentTokens: [],
    });
    const legacyFingerprint = createHash("sha256").update(requestJson, "utf8").digest("hex");
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO outbound_submissions (
        id, account_id, idempotency_key, request_fingerprint, rfc_message_id, request_json,
        status, error_code, error_message, provider_message_id, post_submit_warning,
        submitted_at, confirmed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "11111111-1111-4111-8111-111111111111", "account-1", "sub_legacy", legacyFingerprint,
      legacyMessageId, requestJson, "failed", "smtp_rejected", "recipient@example.com rejected",
      "provider-message-canary", "draft warning canary", null, null, now, now,
    );

    expect(migrateOutboundSubmissionStorage(db, masterKey)).toEqual({ migrated: 1, vacuumed: true });
    const row = db.prepare("SELECT * FROM outbound_submissions WHERE id = ?")
      .get("11111111-1111-4111-8111-111111111111") as Record<string, unknown>;
    expect(row).toMatchObject({ error_message: null, provider_message_id: null, post_submit_warning: null, crypto_version: 1 });
    expect(String(row.request_fingerprint)).toMatch(/^h1\./);
    expect(String(row.request_fingerprint)).not.toBe(legacyFingerprint);
    expect(String(row.rfc_message_id)).not.toContain(legacyMessageId);
    expect(migrateOutboundSubmissionStorage(db, masterKey)).toEqual({ migrated: 0, vacuumed: false });

    const repeated = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_legacy",
      request,
    });
    expect(repeated).toMatchObject({ created: false, submission: { messageId: legacyMessageId } });
    expect(() => prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_legacy",
      request: { ...request, subject: "different" },
    })).toThrow(SubmissionConflictError);
  });

  // VACUUM and WAL checkpointing can exceed Vitest's default timeout on constrained Windows runners.
  it("physically removes outbound plaintext canaries from SQLite and WAL during migration", { timeout: 30_000 }, () => {
    db.close();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nami-outbox-encryption-"));
    temporaryDirectories.push(directory);
    const databasePath = path.join(directory, "nami-mail.db");
    db = openDatabase(databasePath);
    insertAccount(db);
    const canaries = {
      recipient: "NAMI-OUTBOX-RECIPIENT-72d6f29a@example.com",
      subject: "NAMI-OUTBOX-SUBJECT-b1ed69d2-91ca-42ac-ae72-DO-NOT-PERSIST",
      body: "NAMI-OUTBOX-BODY-f7692408-dbb4-43c8-bb30-DO-NOT-PERSIST",
      error: "NAMI-OUTBOX-ERROR-34aa67c4@example.com",
      warning: "NAMI-OUTBOX-WARNING-d2b91a73-64b8-476d-DO-NOT-PERSIST",
    };
    const requestJson = JSON.stringify({
      to: [canaries.recipient], cc: [], inReplyTo: null, references: [], subject: canaries.subject,
      text: canaries.body, html: null, discardDraftId: null, attachmentTokens: [],
    });
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO outbound_submissions (
        id, account_id, idempotency_key, request_fingerprint, rfc_message_id, request_json,
        status, error_code, error_message, provider_message_id, post_submit_warning,
        submitted_at, confirmed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "22222222-2222-4222-8222-222222222222", "account-1", "sub_disk_canary",
      createHash("sha256").update(requestJson).digest("hex"), "<disk-canary@example.com>", requestJson,
      "failed", "smtp_rejected", canaries.error, "provider-disk-canary", canaries.warning,
      null, null, now, now,
    );

    expect(migrateOutboundSubmissionStorage(db, masterKey)).toEqual({ migrated: 1, vacuumed: true });
    db.pragma("wal_checkpoint(TRUNCATE)");
    const bytes = Buffer.concat([databasePath, `${databasePath}-wal`, `${databasePath}-shm`]
      .filter((filePath) => fs.existsSync(filePath))
      .map((filePath) => fs.readFileSync(filePath)));
    const disk = bytes.toString("utf8");
    for (const canary of Object.values(canaries)) expect(disk).not.toContain(canary);
  });

  it("skips the verification sweep on routine startups once the migration marker exists", () => {
    const prepared = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_skip_sweep",
      request,
    });
    expect(migrateOutboundSubmissionStorage(db, masterKey)).toEqual({ migrated: 0, vacuumed: true });

    flipSubmissionEnvelopeByte(db, prepared.submission.id, "request_json");

    // Marker present and nothing migrated: startup no longer decrypts the
    // outbox, so the corrupted row does not fail the migration check (and
    // vacuumed stays false because the sweep never counted the row).
    expect(migrateOutboundSubmissionStorage(db, masterKey)).toEqual({ migrated: 0, vacuumed: false });

    // The degradation is bounded: the corruption still surfaces on first read.
    expect(() => submissionForId(db, masterKey, prepared.submission.id)).toThrow();
  });

  it("forces the full verification sweep when the migration marker is missing", () => {
    const prepared = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      idempotencyKey: "sub_forced_sweep",
      request,
    });
    migrateOutboundSubmissionStorage(db, masterKey);

    flipSubmissionEnvelopeByte(db, prepared.submission.id, "request_json");
    db.prepare("DELETE FROM data_migrations WHERE id = 'outbound-submission-payload-v1'").run();
    expect(() => migrateOutboundSubmissionStorage(db, masterKey)).toThrow();
  });

  it("streams the verification sweep in pages that cover every row", { timeout: migrationTestTimeoutMs }, () => {
    const total = 450; // Spans three pages under VERIFICATION_PAGE_SIZE (200).
    for (let index = 0; index < total; index += 1) insertBulkLegacySubmission(db, index);
    expect(migrateOutboundSubmissionStorage(db, masterKey)).toEqual({ migrated: total, vacuumed: true });

    const envelopeOf = (id: string, column: "request_json" | "encrypted_details"): string =>
      (db.prepare(`SELECT ${column} AS envelope FROM outbound_submissions WHERE id = ?`).get(id) as { envelope: string }).envelope;
    const restoreEnvelope = (id: string, column: "request_json" | "encrypted_details", envelope: string): void => {
      db.prepare(`UPDATE outbound_submissions SET ${column} = ? WHERE id = ?`).run(envelope, id);
    };

    // The final page's last row is only reached when every page advanced.
    db.prepare("DELETE FROM data_migrations WHERE id = 'outbound-submission-payload-v1'").run();
    const lastPageLast = envelopeOf("bulk-449", "request_json");
    flipSubmissionEnvelopeByte(db, "bulk-449", "request_json");
    expect(() => migrateOutboundSubmissionStorage(db, masterKey)).toThrow();
    restoreEnvelope("bulk-449", "request_json", lastPageLast);

    // A corrupted row inside a later page is caught before the sweep ends.
    db.prepare("DELETE FROM data_migrations WHERE id = 'outbound-submission-payload-v1'").run();
    const middlePageFirst = envelopeOf("bulk-200", "encrypted_details");
    flipSubmissionEnvelopeByte(db, "bulk-200", "encrypted_details");
    expect(() => migrateOutboundSubmissionStorage(db, masterKey)).toThrow();
    restoreEnvelope("bulk-200", "encrypted_details", middlePageFirst);

    // After repairs, a forced sweep completes and writes the marker again.
    db.prepare("DELETE FROM data_migrations WHERE id = 'outbound-submission-payload-v1'").run();
    expect(migrateOutboundSubmissionStorage(db, masterKey)).toEqual({ migrated: 0, vacuumed: true });
  });
});

describe("encrypted verification and failure-diagnostic details", () => {
  let db: DatabaseHandle;
  const masterKey = randomBytes(32);

  beforeEach(() => {
    db = openDatabase(":memory:");
    insertAccount(db);
  });

  afterEach(() => {
    db.close();
  });

  it("round-trips diagnostic + verification and preserves them across status rewrites", () => {
    const secret = "do-not-persist-this-secret";
    const rawError = Object.assign(new Error(`535 authentication failed password=${secret}`), {
      code: "EAUTH",
      command: "AUTH",
    });
    const diagnostic = mailFailureDiagnostic(rawError);
    expect(diagnostic).toEqual({ code: "smtp_auth_failed", smtpCommand: "AUTH", phase: "auth" });

    const { submission } = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      request,
    });
    markSubmissionUnknownDelivery(db, masterKey, submission.id, diagnostic.code, "safe Chinese message", diagnostic);

    // The structured diagnostic survives the encrypted-details round trip.
    expect(submissionFailureDiagnosticForId(db, masterKey, submission.id)).toEqual(diagnostic);
    expect(submissionVerificationForId(db, masterKey, submission.id)).toBeUndefined();

    // The scheduler's absent conclusion is an independent auxiliary write.
    const checkedAt = "2026-06-01T12:00:00.000Z";
    recordSubmissionVerification(db, masterKey, submission.id, {
      state: "absent",
      checkedAt,
      attempts: 3,
      lastErrorCode: null,
    });
    expect(submissionVerificationForId(db, masterKey, submission.id)).toEqual({
      state: "absent",
      checkedAt,
      attempts: 3,
      lastErrorCode: null,
    });

    // A subsequent guarded status transition rebuilds details and must carry
    // both auxiliary blocks forward instead of erasing them.
    const confirmed = markSubmissionConfirmed(db, masterKey, submission.id);
    expect(confirmed.deliveryStatus).toBe("confirmed");
    expect(submissionVerificationForId(db, masterKey, submission.id)?.state).toBe("absent");
    expect(submissionFailureDiagnosticForId(db, masterKey, submission.id)?.smtpCommand).toBe("AUTH");

    // Neither the ciphertext column nor the public DTO leaks raw error text or
    // the auxiliary blocks (the contract gains no fields in this change).
    const storedRow = db.prepare("SELECT encrypted_details AS details FROM outbound_submissions WHERE id = ?").get(submission.id) as { details: string };
    expect(storedRow.details).not.toContain(secret);
    expect(storedRow.details).not.toContain("535 authentication failed password=");
    const publicDto = submissionForId(db, masterKey, submission.id) as unknown as Record<string, unknown>;
    expect(publicDto.verification).toBeUndefined();
    expect(publicDto.diagnostic).toBeUndefined();
    expect(JSON.stringify(publicDto)).not.toContain(secret);
  });

  it("accepts the found/unavailable shapes and drops malformed auxiliary blocks on read", () => {
    const { submission } = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "sender@example.com",
      request,
    });

    recordSubmissionVerification(db, masterKey, submission.id, {
      state: "unavailable",
      checkedAt: "not-a-date",
      attempts: 999,
      lastErrorCode: "not a code!!",
    });
    // Conservative normalization: bad date/code fall back to null, out-of-range
    // attempts clamp to 0 rather than throwing on read.
    expect(submissionVerificationForId(db, masterKey, submission.id)).toEqual({
      state: "unavailable",
      checkedAt: null,
      attempts: 0,
      lastErrorCode: null,
    });

    // Directly seal a legacy/garbage details envelope to prove reads never throw.
    const legacyDetails = {
      rfcMessageId: submission.messageId,
      errorMessage: null,
      providerMessageId: null,
      postSubmitWarning: null,
      verification: { state: "mystery", attempts: -2 },
      diagnostic: { code: "invalid code!!", phase: "not-a-phase", smtpCommand: "DROP TABLE" },
    };
    const encrypted = encryptTextEnvelope(
      JSON.stringify(legacyDetails),
      deriveEncryptionKey(masterKey, "outbound-submission-details-v1"),
      `outbound-submissions\0account-1\0${submission.id}\0details-v1`,
    );
    db.prepare("UPDATE outbound_submissions SET encrypted_details = ? WHERE id = ?").run(encrypted, submission.id);

    expect(submissionForId(db, masterKey, submission.id)).toBeTruthy();
    expect(submissionVerificationForId(db, masterKey, submission.id)).toBeUndefined();
    expect(submissionFailureDiagnosticForId(db, masterKey, submission.id)).toBeUndefined();
  });

  it("reads legacy rows that predate verification/diagnostic details", () => {
    insertBulkLegacySubmission(db, 7);
    const legacy = submissionForId(db, masterKey, "bulk-007");
    expect(legacy).toMatchObject({ id: "bulk-007", deliveryStatus: "failed" });
    expect(submissionVerificationForId(db, masterKey, "bulk-007")).toBeUndefined();
    expect(submissionFailureDiagnosticForId(db, masterKey, "bulk-007")).toBeUndefined();
  });
});
