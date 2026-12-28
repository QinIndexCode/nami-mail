import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as mailModule from "../src/mail.js";

const { imapClientForAccount } = vi.hoisted(() => ({ imapClientForAccount: vi.fn() }));

vi.mock("../src/mail.js", async (importOriginal) => {
  const actual = await importOriginal<typeof mailModule>();
  return { ...actual, imapClientForAccount };
});

import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { openDatabase, type DatabaseHandle } from "../src/db.js";
import {
  markSubmissionConfirmed,
  markSubmissionFailed,
  markSubmissionSubmitted,
  markSubmissionUnknownDelivery,
  prepareSubmission,
  submissionVerificationForId,
} from "../src/outbox.js";

const MASTER_KEY = Buffer.alloc(32, 8);
const ACCOUNT_ID = "account-1";
const MISSING_UUID = "00000000-0000-4000-8000-000000000000";

const sentFolder = {
  path: "Sent",
  listed: true,
  flags: new Set<string>(),
  specialUse: "\\Sent",
};

function insertAccount(db: DatabaseHandle): void {
  db.prepare(`
    INSERT INTO accounts (
      id, email, provider, provider_name, encrypted_password,
      imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
      username_mode, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    ACCOUNT_ID, "sender@example.com", "custom", "Demo", "encrypted",
    "imap.example.com", 993, 1, "smtp.example.com", 465, 1,
    "email", "connected", new Date().toISOString(),
  );
}

describe("POST /api/submissions/:id/verify-sent", () => {
  let app: FastifyInstance;
  let db: DatabaseHandle;
  let search: ReturnType<typeof vi.fn>;
  let fetchOne: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    db = openDatabase(":memory:");
    insertAccount(db);

    search = vi.fn();
    fetchOne = vi.fn();
    const client = {
      usable: true,
      connect: vi.fn(async () => undefined),
      list: vi.fn(async () => [sentFolder]),
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      search,
      fetchOne,
      logout: vi.fn(async () => undefined),
    };
    imapClientForAccount.mockResolvedValue(client);

    app = await buildApp({ db, masterKey: MASTER_KEY });
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  function prepareId(): { id: string; messageId: string } {
    const { submission } = prepareSubmission(db, MASTER_KEY, {
      accountId: ACCOUNT_ID,
      accountEmail: "sender@example.com",
      request: {
        to: ["recipient@example.com"],
        subject: "Verify through the route",
        text: "The route returns the three business states with HTTP 200.",
        attachmentTokens: [],
      },
    });
    return { id: submission.id, messageId: submission.messageId };
  }

  it("reports found, confirms the guarded ledger row and persists the conclusion", async () => {
    const message = prepareId();
    markSubmissionSubmitted(db, MASTER_KEY, message.id, "<provider-id@example.test>");
    search.mockResolvedValue([11]);
    fetchOne.mockResolvedValue({ envelope: { messageId: message.messageId } });

    const response = await app.inject({
      method: "POST",
      url: `/api/submissions/${message.id}/verify-sent`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      ok: boolean;
      confirmed: boolean;
      verification: { state: string; checkedAt: string | null };
      submission: { deliveryStatus: string };
    };
    expect(body.ok).toBe(true);
    expect(body.confirmed).toBe(true);
    expect(body.verification.state).toBe("found");
    expect(body.verification.checkedAt).toEqual(expect.any(String));
    expect(body.submission.deliveryStatus).toBe("confirmed");

    const lookup = await app.inject({ method: "GET", url: `/api/submissions/${message.id}` });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json()).toMatchObject({ submission: { deliveryStatus: "confirmed" } });
    expect(submissionVerificationForId(db, MASTER_KEY, message.id)).toMatchObject({
      state: "found",
      attempts: 1,
    });
  });

  it("reports absent without changing an unknown_delivery status", async () => {
    const message = prepareId();
    markSubmissionUnknownDelivery(db, MASTER_KEY, message.id, "timeout", "safe message");
    search.mockResolvedValue([]);

    const response = await app.inject({
      method: "POST",
      url: `/api/submissions/${message.id}/verify-sent`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      confirmed: boolean;
      verification: { state: string };
      submission: { deliveryStatus: string };
    };
    expect(body.confirmed).toBe(false);
    expect(body.verification.state).toBe("absent");
    expect(body.submission.deliveryStatus).toBe("unknown_delivery");
    expect(submissionVerificationForId(db, MASTER_KEY, message.id)).toMatchObject({ state: "absent" });
  });

  it("allows verifying a failed row and keeps the failed status on absent", async () => {
    const message = prepareId();
    markSubmissionFailed(db, MASTER_KEY, message.id, "smtp_auth_failed", "safe message");
    search.mockResolvedValue([]);

    const response = await app.inject({
      method: "POST",
      url: `/api/submissions/${message.id}/verify-sent`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      confirmed: false,
      verification: { state: "absent" },
      submission: { deliveryStatus: "failed" },
    });
  });

  it("reports confirmed: false when Sent matches a failed row whose status stays failed", async () => {
    const message = prepareId();
    markSubmissionFailed(db, MASTER_KEY, message.id, "smtp_auth_failed", "safe message");
    search.mockResolvedValue([21]);
    fetchOne.mockResolvedValue({ envelope: { messageId: message.messageId } });

    const response = await app.inject({
      method: "POST",
      url: `/api/submissions/${message.id}/verify-sent`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      confirmed: false,
      verification: { state: "found" },
      submission: { deliveryStatus: "failed" },
    });
    expect(submissionVerificationForId(db, MASTER_KEY, message.id)).toMatchObject({
      state: "found",
      attempts: 1,
    });
  });

  it("answers unavailable with HTTP 200 and a safe code when IMAP fails", async () => {
    const secret = "imap-route-secret";
    const message = prepareId();
    markSubmissionUnknownDelivery(db, MASTER_KEY, message.id, "timeout", "safe message");
    search.mockRejectedValue(Object.assign(
      new Error(`ETIMEDOUT search failed password=${secret}`),
      { code: "ETIMEDOUT" },
    ));

    const response = await app.inject({
      method: "POST",
      url: `/api/submissions/${message.id}/verify-sent`,
    });

    // Deliberately 200: unavailable is a business state for the neutral note,
    // not a request error that the API client would turn into an exception.
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      confirmed: boolean;
      verification: { state: string; code: string };
      submission: { deliveryStatus: string };
    };
    expect(body.confirmed).toBe(false);
    expect(body.verification).toMatchObject({ state: "unavailable", code: "timeout" });
    expect(body.submission.deliveryStatus).toBe("unknown_delivery");
    expect(response.body).not.toContain(secret);
    expect(response.body).not.toContain("ETIMEDOUT search failed");
    expect(submissionVerificationForId(db, MASTER_KEY, message.id)).toMatchObject({
      state: "unavailable",
      lastErrorCode: "timeout",
    });
  });

  it("short-circuits an already confirmed row without touching IMAP", async () => {
    const message = prepareId();
    markSubmissionSubmitted(db, MASTER_KEY, message.id, "<provider-id@example.test>");
    markSubmissionConfirmed(db, MASTER_KEY, message.id);

    const response = await app.inject({
      method: "POST",
      url: `/api/submissions/${message.id}/verify-sent`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      confirmed: true,
      verification: { state: "found", checkedAt: null },
      submission: expect.objectContaining({ id: message.id, deliveryStatus: "confirmed" }),
    });
    expect(imapClientForAccount).not.toHaveBeenCalled();
  });

  it("rejects a pending (not yet sent) row with 409", async () => {
    const message = prepareId();

    const response = await app.inject({
      method: "POST",
      url: `/api/submissions/${message.id}/verify-sent`,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ ok: false, code: "conflict" });
    expect(imapClientForAccount).not.toHaveBeenCalled();
  });

  it("returns 400 for a non-UUID id and 404 for an unknown UUID", async () => {
    const invalid = await app.inject({ method: "POST", url: "/api/submissions/not-a-uuid/verify-sent" });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ ok: false, code: "invalid_argument" });

    const missing = await app.inject({ method: "POST", url: `/api/submissions/${MISSING_UUID}/verify-sent` });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ ok: false, code: "not_found" });
  });
});
