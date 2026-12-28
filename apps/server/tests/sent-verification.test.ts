import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as mailModule from "../src/mail.js";

// The verifier only needs the IMAP client factory; mock it at the mail module
// boundary while keeping the real mailErrorCode taxonomy.
const { imapClientForAccount } = vi.hoisted(() => ({ imapClientForAccount: vi.fn() }));

vi.mock("../src/mail.js", async (importOriginal) => {
  const actual = await importOriginal<typeof mailModule>();
  return { ...actual, imapClientForAccount };
});

import { openDatabase, type DatabaseHandle } from "../src/db.js";
import { mailErrorCode } from "../src/mail.js";
import {
  markSubmissionConfirmed,
  markSubmissionSubmitted,
  markSubmissionUnknownDelivery,
  prepareSubmission,
  recordSubmissionVerification,
  submissionVerificationForId,
} from "../src/outbox.js";
import { verifySubmissionInSentMailbox } from "../src/sync-sent-verify.js";

const MASTER_KEY = Buffer.alloc(32, 31);
const ACCOUNT_ID = "account-1";

const sentFolder = {
  path: "Sent",
  name: "Sent",
  listed: true,
  flags: new Set<string>(),
  specialUse: "\\Sent",
};

const request = {
  to: ["recipient@example.test"],
  subject: "Verify the sent copy",
  text: "The exact RFC Message-ID is the only confirmation key.",
  attachmentTokens: [],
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

describe("verifySubmissionInSentMailbox: exact Message-ID evidence", () => {
  let db: DatabaseHandle;
  let search: ReturnType<typeof vi.fn>;
  let fetchOne: ReturnType<typeof vi.fn>;
  let logout: ReturnType<typeof vi.fn>;
  let release: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    db = openDatabase(":memory:");
    insertAccount(db);

    search = vi.fn();
    fetchOne = vi.fn();
    logout = vi.fn(async () => undefined);
    release = vi.fn();
    const client = {
      usable: true,
      connect: vi.fn(async () => undefined),
      list: vi.fn(async () => [sentFolder]),
      getMailboxLock: vi.fn(async () => ({ release })),
      search,
      fetchOne,
      logout,
    };
    imapClientForAccount.mockResolvedValue(client);
  });

  function prepareMessage(): { id: string; messageId: string } {
    const { submission } = prepareSubmission(db, MASTER_KEY, {
      accountId: ACCOUNT_ID,
      accountEmail: "sender@example.com",
      request,
    });
    return { id: submission.id, messageId: submission.messageId };
  }

  it("returns true only when a fetched ENVELOPE matches the exact Message-ID", async () => {
    const message = prepareMessage();
    search.mockResolvedValue([42]);
    fetchOne.mockResolvedValue({ envelope: { messageId: message.messageId } });

    await expect(
      verifySubmissionInSentMailbox(db, MASTER_KEY, ACCOUNT_ID, message.messageId),
    ).resolves.toBe(true);
    expect(search).toHaveBeenCalledWith(
      { header: { "Message-ID": message.messageId } },
      { uid: true },
    );
    expect(fetchOne).toHaveBeenCalledWith(42, { envelope: true }, { uid: true });
    expect(release).toHaveBeenCalledTimes(1);
    expect(logout).toHaveBeenCalledTimes(1);

    // The positive observation plus the guarded state transition persist the
    // found conclusion without involving SMTP.
    markSubmissionSubmitted(db, MASTER_KEY, message.id, "<provider-id@example.test>");
    recordSubmissionVerification(db, MASTER_KEY, message.id, {
      state: "found",
      checkedAt: "2026-06-01T12:00:00.000Z",
      attempts: 1,
      lastErrorCode: null,
    });
    expect(markSubmissionConfirmed(db, MASTER_KEY, message.id)).toMatchObject({
      id: message.id,
      deliveryStatus: "confirmed",
    });
    expect(submissionVerificationForId(db, MASTER_KEY, message.id)).toMatchObject({
      state: "found",
      attempts: 1,
      lastErrorCode: null,
    });
  });

  it("returns false when the candidate ENVELOPE differs, even if the header search hit", async () => {
    const message = prepareMessage();
    search.mockResolvedValue([7]);
    fetchOne.mockResolvedValue({ envelope: { messageId: "<someone-elses@example.test>" } });

    await expect(
      verifySubmissionInSentMailbox(db, MASTER_KEY, ACCOUNT_ID, message.messageId),
    ).resolves.toBe(false);

    // A negative conclusion is an auxiliary write only: the delivery status
    // stays exactly what the runner recorded.
    markSubmissionUnknownDelivery(db, MASTER_KEY, message.id, "timeout", "safe message");
    recordSubmissionVerification(db, MASTER_KEY, message.id, {
      state: "absent",
      checkedAt: "2026-06-01T12:05:00.000Z",
      attempts: 1,
      lastErrorCode: null,
    });
    expect(
      db.prepare("SELECT status FROM outbound_submissions WHERE id = ?").get(message.id),
    ).toMatchObject({ status: "unknown_delivery" });
    expect(submissionVerificationForId(db, MASTER_KEY, message.id)).toMatchObject({ state: "absent" });
  });

  it("returns false when Sent has no candidate UIDs", async () => {
    const message = prepareMessage();
    search.mockResolvedValue([]);

    await expect(
      verifySubmissionInSentMailbox(db, MASTER_KEY, ACCOUNT_ID, message.messageId),
    ).resolves.toBe(false);
    expect(fetchOne).not.toHaveBeenCalled();
  });

  it("propagates a transport failure so the caller can record unavailable with a safe code", async () => {
    const message = prepareMessage();
    const secret = "imap-secret-token";
    search.mockRejectedValue(Object.assign(
      new Error(`ETIMEDOUT while searching password=${secret}`),
      { code: "ETIMEDOUT" },
    ));

    await expect(
      verifySubmissionInSentMailbox(db, MASTER_KEY, ACCOUNT_ID, message.messageId),
    ).rejects.toThrow(/ETIMEDOUT/);
    expect(logout).toHaveBeenCalledTimes(1);

    // The route/scheduler maps the throw to the normalized taxonomy code and
    // persists it; the raw message (with the secret) is never stored.
    const caught = await verifySubmissionInSentMailbox(
      db, MASTER_KEY, ACCOUNT_ID, message.messageId,
    ).catch((error: unknown) => error);
    const code = mailErrorCode(caught);
    expect(code).toBe("timeout");

    markSubmissionUnknownDelivery(db, MASTER_KEY, message.id, "timeout", "safe message");
    recordSubmissionVerification(db, MASTER_KEY, message.id, {
      state: "unavailable",
      checkedAt: "2026-06-01T12:10:00.000Z",
      attempts: 1,
      lastErrorCode: code,
    });
    const stored = JSON.stringify(
      db.prepare("SELECT encrypted_details AS details FROM outbound_submissions WHERE id = ?").get(message.id),
    );
    expect(stored).not.toContain(secret);
    expect(submissionVerificationForId(db, MASTER_KEY, message.id)).toMatchObject({
      state: "unavailable",
      lastErrorCode: "timeout",
    });
    expect(
      db.prepare("SELECT status FROM outbound_submissions WHERE id = ?").get(message.id),
    ).toMatchObject({ status: "unknown_delivery" });
  });
});
