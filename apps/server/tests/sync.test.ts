import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as mailModule from "../src/mail.js";

const { imapClientForAccount } = vi.hoisted(() => ({ imapClientForAccount: vi.fn() }));

vi.mock("../src/mail.js", async (importOriginal) => {
  const actual = await importOriginal<typeof mailModule>();
  return { ...actual, imapClientForAccount };
});

import { openDatabase, type DatabaseHandle } from "../src/db.js";
import {
  MAILBOX_SYNCING_ERROR,
  MAIL_MOVE_IN_FLIGHT_ERROR,
  MOVE_LOCATION_UNVERIFIED_ERROR,
  PENDING_MOVE_RECONCILIATION_ERROR,
  hasPendingMove,
  hasUnverifiedMoveLocation,
  encryptMessagePayload,
  messagePayloadForRow,
  migrateMessageStorage,
  type MessageStorageRow,
} from "../src/message-storage.js";
import { markSubmissionSubmitted, prepareSubmission, submissionForId } from "../src/outbox.js";
import { remoteIdLookup } from "../src/message-remote-id.js";
import {
  MAX_STORED_HTML_BODY_BYTES,
  MAX_STORED_TEXT_BODY_BYTES,
  TRUNCATED_BODY_NOTICE,
} from "../src/message-body-limits.js";
import { syncAccount } from "../src/sync.js";
import { scheduleSentSubmissionVerification, verifySubmissionInSentMailbox } from "../src/sync-sent-verify.js";
import { batchMoveMessages, moveMessage } from "../src/sync-moves.js";
import { updateMessageFlags } from "../src/sync-flags.js";
import {
  ACCOUNT_SYNC_WAIT_MS,
  markAccountMoving,
  unmarkAccountMoving,
  waitForAccountSyncIdle,
  waitUntil,
} from "../src/sync-locks.js";

/**
 * The unread badge of one folder, derived from `messages` the way the app now
 * derives it. `folders.unseen` no longer exists and no write path nudges a
 * counter (contract §3.6, I4), so the tests below ask the target state directly
 * instead of reading the column the increment used to land on. The predicate is
 * spelled out rather than imported so this stays a check on the target state and
 * not a mirror of the code that reads it.
 */
function folderUnseen(db: DatabaseHandle, path: string, accountId = "account-1"): number {
  return (db.prepare(
    "SELECT COUNT(*) AS count FROM messages WHERE account_id = ? AND effective_mailbox = ? AND flags_json NOT LIKE '%\\Seen%'",
  ).get(accountId, path) as { count: number }).count;
}

/** The message count of one folder, derived the same way. */
function folderTotal(db: DatabaseHandle, path: string, accountId = "account-1"): number {
  return (db.prepare(
    "SELECT COUNT(*) AS count FROM messages WHERE account_id = ? AND effective_mailbox = ?",
  ).get(accountId, path) as { count: number }).count;
}

/** Both badge numbers of one folder, in the shape the sidebar reports them. */
function folderBadge(db: DatabaseHandle, path: string, accountId = "account-1") {
  return { total: folderTotal(db, path, accountId), unseen: folderUnseen(db, path, accountId) };
}

describe("IMAP message flag updates", () => {
  let db: DatabaseHandle;
  const masterKey = Buffer.alloc(32, 7);
  const lock = { release: vi.fn() };
  // R14: the members the sync paths touch but this describe's happy path does
  // not (fetch/search/fetchOne) are declared so late tests can type-check
  // against the same client; the Optional connect/lock signatures match the
  // mockImplementation closures the tests install.
  const client = {
    usable: true,
    connect: vi.fn((): Promise<void> => Promise.resolve()),
    getMailboxLock: vi.fn(async (_path: string) => lock),
    messageFlagsAdd: vi.fn(async (): Promise<boolean | undefined> => undefined),
    messageFlagsRemove: vi.fn(async (): Promise<boolean | undefined> => undefined),
    messageMove: vi.fn(),
    logout: vi.fn(async () => undefined),
    fetch: vi.fn(),
    search: vi.fn(),
    fetchOne: vi.fn(),
    // The selected mailbox as ImapFlow reports it after SELECT. Reset per test:
    // a test that assigns a generation would otherwise leak it into every test
    // after it, and the generation guard reads this value on every write.
    mailbox: false as false | { exists: number; uidValidity: bigint },
  };

  beforeEach(() => {
    db = openDatabase(":memory:");
    vi.clearAllMocks();
    client.mailbox = false;
    client.getMailboxLock.mockImplementation(async () => lock);
    imapClientForAccount.mockReturnValue(client);
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("account-1", "demo@example.com", "custom", "Demo", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", now);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-1", "account-1", "INBOX", 42, "Subject", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify(["\\Seen", "$Custom"]), 0, 0, now);
    db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)")
      .run("account-1", "INBOX", "Inbox", "\\Inbox");
  });

  afterEach(() => {
    db.close();
  });

  /**
   * Records what a move path hands the Agent event sink *inside* its
   * transaction, so a test can assert both what was announced and in what
   * order. `acquireLease` returns a fixed lease so the assertions can name it.
   */
  function eventSink() {
    return {
      acquireLease: vi.fn(() => ({ accountId: "account-1", generation: 1 })),
      messageUpsertedWithinTransaction: vi.fn(),
      messageDeletedWithinTransaction: vi.fn(),
    };
  }

  it("updates the real IMAP flags and only then mirrors the requested values locally", async () => {
    await updateMessageFlags(db, Buffer.alloc(32, 7), "message-1", { seen: false, flagged: true });

    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.getMailboxLock).toHaveBeenCalledWith("INBOX");
    expect(client.messageFlagsAdd).toHaveBeenCalledWith(42, ["\\Flagged"], { uid: true });
    expect(client.messageFlagsRemove).toHaveBeenCalledWith(42, ["\\Seen"], { uid: true });
    expect(lock.release).toHaveBeenCalledTimes(1);
    expect(client.logout).toHaveBeenCalledTimes(1);
    const row = db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("message-1") as { flags_json: string };
    expect(JSON.parse(row.flags_json)).toEqual(["$Custom", "\\Flagged"]);
    expect(folderUnseen(db, "INBOX")).toBe(1);
  });

  it("does not change the local cache when the IMAP flag mutation fails", async () => {
    client.messageFlagsAdd.mockRejectedValueOnce(new Error("IMAP rejected flag update"));

    await expect(updateMessageFlags(db, Buffer.alloc(32, 7), "message-1", { flagged: true })).rejects.toThrow("IMAP rejected flag update");

    const row = db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("message-1") as { flags_json: string };
    expect(JSON.parse(row.flags_json)).toEqual(["\\Seen", "$Custom"]);
    expect(lock.release).toHaveBeenCalledTimes(1);
    expect(client.logout).toHaveBeenCalledTimes(1);
  });

  it("moves the folder's unread badge only with a confirmed IMAP seen transition", async () => {
    await updateMessageFlags(db, Buffer.alloc(32, 7), "message-1", { seen: false });
    expect(folderUnseen(db, "INBOX")).toBe(1);

    await updateMessageFlags(db, Buffer.alloc(32, 7), "message-1", { seen: true });
    expect(folderUnseen(db, "INBOX")).toBe(0);

    // The old shape of this test was about a counter that could drift and had to
    // be clamped at zero. A derived count has no state to drift: it follows the
    // row's flags, which is all this still asserts.
    db.prepare("UPDATE messages SET flags_json = ? WHERE id = ?").run("[]", "message-1");
    expect(folderUnseen(db, "INBOX")).toBe(1);
    await updateMessageFlags(db, Buffer.alloc(32, 7), "message-1", { seen: true });
    expect(folderUnseen(db, "INBOX")).toBe(0);
  });

  it("does not alter message flags or the folder unread count when IMAP returns no confirmed STORE result", async () => {
    client.messageFlagsRemove.mockResolvedValueOnce(false);

    await expect(updateMessageFlags(db, Buffer.alloc(32, 7), "message-1", { seen: false }))
      .rejects.toThrow("邮件服务器未确认状态更新，请稍后重试。");

    const message = db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("message-1") as { flags_json: string };
    expect(JSON.parse(message.flags_json)).toEqual(["\\Seen", "$Custom"]);
    expect(folderUnseen(db, "INBOX")).toBe(0);
  });

  it("emits a duplicate-destination tombstone from a read taken before the UIDPLUS delete", async () => {
    // The duplicate-detection read has to run *before* the DELETE in the same
    // transaction: the Agent sink can only tombstone the ids it read, and once
    // the DELETE has run there is nothing left to find. Nothing else observes
    // the order — the row disappears either way — so without this assertion a
    // move path that swapped the two statements would still pass every
    // other test in this file.
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "[Gmail]/All Mail", "All Mail", "\\All", "1");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, all_mail_archived, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "all-mail-copy", "account-1", "[Gmail]/All Mail", 84, "h1.same-message", 0, "All Mail copy", "Demo", "demo@example.com", "[]",
      now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "[Gmail]/All Mail",
      uidMap: new Map([[42, 84]]),
      uidValidity: 1n,
    });
    const events = eventSink();

    await expect(moveMessage(db, masterKey, "message-1", "archive", undefined, events))
      .resolves.toMatchObject({ uid: 84 });

    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("all-mail-copy")).toBeUndefined();
    // The tombstone carries the row as it was *found*: the cache must learn
    // the copy is gone from under the identity it had before the delete.
    expect(events.messageDeletedWithinTransaction).toHaveBeenCalledWith(
      { accountId: "account-1", generation: 1 },
      "all-mail-copy",
      {
        reason: "move-destination-duplicate",
        mailbox: "[Gmail]/All Mail",
        uid: 84,
        remoteIdLookup: "h1.same-message",
        flagsJson: "[\"\\\\Seen\"]",
        allMailArchived: 0,
      },
    );
    // The surviving row is announced as the confirmed move, after the
    // tombstones it replaced — the same order the move path has always used.
    expect(events.messageUpsertedWithinTransaction).toHaveBeenCalledWith(
      { accountId: "account-1", generation: 1 },
      "message-1",
      expect.objectContaining({ transition: "move-confirmed", mailbox: "[Gmail]/All Mail", uid: 84 }),
    );
    expect(events.messageDeletedWithinTransaction.mock.invocationCallOrder[0])
      .toBeLessThan(events.messageUpsertedWithinTransaction.mock.invocationCallOrder[0]!);
  });

  it("emits a duplicate-destination tombstone from a read taken before the reconciliation delete", async () => {
    // The same read-before-write ordering, on the server-without-UIDPLUS path
    // where the duplicate is recognised by `remote_id_lookup` rather than by
    // the destination UID.
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "archive-copy", "account-1", "Archive", 7, "h1.same-message", "Archive copy", "Demo", "demo@example.com", "[]",
      now, "", "", "", "[]", 0, 0, now,
    );
    db.prepare("UPDATE messages SET remote_id_lookup = ? WHERE id = ?").run("h1.same-message", "message-1");
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Archive" });
    const events = eventSink();

    await expect(moveMessage(db, masterKey, "message-1", "archive", undefined, events))
      .resolves.toMatchObject({ refreshPending: true });

    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("archive-copy")).toBeUndefined();
    expect(events.messageDeletedWithinTransaction).toHaveBeenCalledWith(
      { accountId: "account-1", generation: 1 },
      "archive-copy",
      {
        reason: "move-destination-duplicate",
        mailbox: "Archive",
        uid: 7,
        remoteIdLookup: "h1.same-message",
        flagsJson: "[]",
        allMailArchived: null,
      },
    );
  });

  it("preserves the encrypted source cache row when UIDPLUS maps an archive move into Gmail All Mail", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "[Gmail]/All Mail", "All Mail", "\\All", "1");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, all_mail_archived, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "all-mail-copy", "account-1", "[Gmail]/All Mail", 84, "h1.same-message", 0, "All Mail copy", "Demo", "demo@example.com", "[]",
      now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );
    migrateMessageStorage(db, masterKey);
    const before = db.prepare("SELECT * FROM messages WHERE id = ?").get("message-1") as MessageStorageRow;
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "[Gmail]/All Mail",
      uidMap: new Map([[42, 84]]),
      uidValidity: 1n,
    });

    const result = await moveMessage(db, masterKey, "message-1", "archive");

    expect(result).toEqual({ accountId: "account-1", destination: "[Gmail]/All Mail", refreshPending: false, uid: 84, uidValidity: "1" });
    expect(client.messageMove).toHaveBeenCalledWith(42, "[Gmail]/All Mail", { uid: true });
    const rows = db.prepare("SELECT * FROM messages WHERE account_id = ? AND mailbox = ? AND uid = ?")
      .all("account-1", "[Gmail]/All Mail", 84) as MessageStorageRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "message-1", all_mail_archived: 1 });
    expect(rows[0]!.encrypted_payload).toBe(before.encrypted_payload);
    expect(messagePayloadForRow(rows[0]!, masterKey)).toMatchObject({ subject: "Subject" });
    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("all-mail-copy")).toBeUndefined();
    expect(folderBadge(db, "INBOX")).toEqual({ total: 0, unseen: 0 });
    expect(folderBadge(db, "[Gmail]/All Mail")).toEqual({ total: 1, unseen: 0 });
  });

  it("moves both folders' derived badges with a confirmed unread archive move", async () => {
    db.prepare("UPDATE messages SET flags_json = ? WHERE id = ?").run("[]", "message-1");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Archive", uidMap: new Map([[42, 84]]), uidValidity: 1n });

    await expect(moveMessage(db, masterKey, "message-1", "archive"))
      .resolves.toEqual({ accountId: "account-1", destination: "Archive", refreshPending: false, uid: 84, uidValidity: "1" });

    expect(folderBadge(db, "INBOX")).toEqual({ total: 0, unseen: 0 });
    expect(folderBadge(db, "Archive")).toEqual({ total: 1, unseen: 1 });
  });

  it("moves both folders' derived badges with a confirmed unread move to trash", async () => {
    db.prepare("UPDATE messages SET flags_json = ? WHERE id = ?").run("[]", "message-1");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Trash", "Trash", "\\Trash", "1");
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Trash", uidMap: new Map([[42, 84]]), uidValidity: 1n });

    await expect(moveMessage(db, masterKey, "message-1", "trash"))
      .resolves.toEqual({ accountId: "account-1", destination: "Trash", refreshPending: false, uid: 84, uidValidity: "1" });

    expect(folderBadge(db, "INBOX")).toEqual({ total: 0, unseen: 0 });
    expect(folderBadge(db, "Trash")).toEqual({ total: 1, unseen: 1 });
  });

  it("moves a reported message into the SPECIAL-USE Junk folder", async () => {
    db.prepare("UPDATE messages SET flags_json = ? WHERE id = ?").run("[]", "message-1");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Junk", "Junk", "\\Junk", "1");
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Junk", uidMap: new Map([[42, 84]]), uidValidity: 1n });

    await expect(moveMessage(db, masterKey, "message-1", "junk"))
      .resolves.toEqual({ accountId: "account-1", destination: "Junk", refreshPending: false, uid: 84, uidValidity: "1" });

    expect(folderBadge(db, "INBOX")).toEqual({ total: 0, unseen: 0 });
    expect(folderBadge(db, "Junk")).toEqual({ total: 1, unseen: 1 });
  });

  it("recovers a misclassified message from Junk back into INBOX", async () => {
    db.prepare("UPDATE messages SET mailbox = ?, flags_json = ? WHERE id = ?").run("Junk", "[]", "message-1");
    db.prepare("UPDATE folders SET uid_validity = ? WHERE account_id = ? AND path = ?").run("1", "account-1", "INBOX");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Junk", "Junk", "\\Junk", "1");
    client.messageMove.mockResolvedValueOnce({ path: "Junk", destination: "INBOX", uidMap: new Map([[42, 84]]), uidValidity: 1n });

    await expect(moveMessage(db, masterKey, "message-1", "inbox"))
      .resolves.toEqual({ accountId: "account-1", destination: "INBOX", refreshPending: false, uid: 84, uidValidity: "1" });

    expect(folderBadge(db, "Junk")).toEqual({ total: 0, unseen: 0 });
    expect(folderBadge(db, "INBOX")).toEqual({ total: 1, unseen: 1 });
  });

  it("persists a source-preserving move intent before IMAP and clears it only after source membership is observed", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const source = Buffer.from("Subject: Source still present\r\n\r\nBody");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    client.messageMove.mockImplementationOnce(async () => {
      expect(db.prepare(`
        SELECT mailbox, uid, pending_move_destination, pending_move_state,
               pending_move_candidate_uid, pending_move_special_use
        FROM messages WHERE id = ?
      `).get("message-1")).toEqual({
        mailbox: "INBOX",
        uid: 42,
        pending_move_destination: "Archive",
        pending_move_state: "intent",
        pending_move_candidate_uid: null,
        pending_move_special_use: "\\Archive",
      });
      throw new Error("socket closed after MOVE command");
    });

    await expect(moveMessage(db, masterKey, "message-1", "archive"))
      .resolves.toEqual({ accountId: "account-1", destination: "Archive", refreshPending: true, uncertain: true });
    expect(db.prepare(`
      SELECT mailbox, uid, pending_move_destination, pending_move_state,
             pending_move_candidate_uid, pending_move_special_use
      FROM messages WHERE id = ?
    `).get("message-1")).toEqual({
      mailbox: "INBOX",
      uid: 42,
      pending_move_destination: "Archive",
      pending_move_state: "intent",
      pending_move_candidate_uid: null,
      pending_move_special_use: "\\Archive",
    });
    expect(folderBadge(db, "INBOX")).toEqual({ total: 1, unseen: 0 });
    expect(folderBadge(db, "Archive")).toEqual({ total: 0, unseen: 0 });

    const fetch = vi.fn(async function* (range: unknown, query: { source?: unknown }) {
      if (query.source) {
        yield {
          uid: 42,
          emailId: "source-still-present",
          flags: new Set(["\\Seen"]),
          internalDate: new Date("2026-07-22T00:00:00.000Z"),
          size: source.length,
          source,
        };
        return;
      }
      if (Array.isArray(range) && range.includes(42)) {
        yield { uid: 42, emailId: "source-still-present", flags: new Set(["\\Seen"]) };
        return;
      }
      yield { uid: 42, emailId: "source-still-present", flags: new Set(["\\Seen"]) };
    });
    Object.assign(client, {
      mailbox: { exists: 42, uidValidity: 1n },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch,
    });
    db.prepare("UPDATE folders SET uid_validity = ? WHERE account_id = ? AND path = ?")
      .run("1", "account-1", "INBOX");

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 1 });

    expect(db.prepare(`
      SELECT mailbox, uid, pending_move_destination, pending_move_state,
             pending_move_candidate_uid, pending_move_special_use
      FROM messages WHERE id = ?
    `).get("message-1")).toEqual({
      mailbox: "INBOX",
      uid: 42,
      pending_move_destination: null,
      pending_move_state: null,
      pending_move_candidate_uid: null,
      pending_move_special_use: null,
    });
    expect(fetch).toHaveBeenCalledWith([42], { uid: true }, { uid: true });
    expect(client.messageMove).toHaveBeenCalledTimes(1);
  });

  it("retries a stale move intent when the source UID is still present", async () => {
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    // A previous MOVE response was lost and the row still carries the intent.
    db.prepare(`
      UPDATE messages
      SET pending_move_destination = ?, pending_move_state = 'intent', pending_move_special_use = ?
      WHERE id = ?
    `).run("Archive", "\\Archive", "message-1");
    Object.assign(client, {
      fetch: vi.fn(async function* (range: unknown) {
        if (Array.isArray(range) && range.includes(42)) {
          yield { uid: 42, emailId: "stale-intent-source", flags: new Set(["\\Seen"]) };
        }
      }),
    });
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Archive", uidMap: new Map([[42, 84]]), uidValidity: 1n });

    await expect(moveMessage(db, masterKey, "message-1", "archive"))
      .resolves.toEqual({ accountId: "account-1", destination: "Archive", refreshPending: false, uid: 84, uidValidity: "1" });

    // The probe proved the earlier MOVE never executed: the stale intent was
    // discarded and a fresh move ran on the same connection.
    expect(client.fetch).toHaveBeenCalledWith([42], { uid: true }, { uid: true });
    expect(client.messageMove).toHaveBeenCalledWith(42, "Archive", { uid: true });
    expect(client.connect).toHaveBeenCalledTimes(1);
    const row = db.prepare(`
      SELECT mailbox, uid, pending_move_destination, pending_move_state
      FROM messages WHERE id = ?
    `).get("message-1");
    expect(row).toEqual({ mailbox: "Archive", uid: 84, pending_move_destination: null, pending_move_state: null });
  });

  it("names the dispatching move instead of the pending-move state when the account is busy", async () => {
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");

    // Only account-level state is involved: this message has no pending move,
    // so the pending-move wording would send the user (and any later
    // investigation) after the wrong condition.
    markAccountMoving("account-1");
    try {
      await expect(moveMessage(db, masterKey, "message-1", "archive"))
        .rejects.toThrow(MAIL_MOVE_IN_FLIGHT_ERROR);
      expect(client.messageMove).not.toHaveBeenCalled();
      const row = db.prepare("SELECT pending_move_destination, pending_move_state FROM messages WHERE id = ?").get("message-1");
      expect(row).toEqual({ pending_move_destination: null, pending_move_state: null });
    } finally {
      unmarkAccountMoving("account-1");
    }
  });

  it("waits out a running sync pass instead of failing the user's action", async () => {
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Archive", uidMap: new Map([[42, 84]]) });

    // Hold the pass open on connect so the move arrives while the account is
    // genuinely syncing. `syncAccount` claims the account synchronously, so
    // starting it first is what makes the timing deterministic.
    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    client.connect.mockImplementationOnce(() => gate);
    const pass = syncAccount(db, masterKey, "account-1", 20, undefined, undefined, undefined).catch(() => undefined);

    try {
      const moved = moveMessage(db, masterKey, "message-1", "archive");
      // Before this change the move rejected here in ~2ms with the pending-move
      // message; now it waits for the pass to release the account.
      releaseConnect();
      await expect(moved).resolves.toMatchObject({ destination: "Archive" });
    } finally {
      releaseConnect();
      await pass;
    }
  });

  it("reports a still-syncing account when the pass outlives the wait budget", async () => {
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");

    // A pass that does not release the account within the budget must surface
    // an accurate, retryable reason — not the pending-move message and not a
    // silent hang until the renderer's 30s timeout.
    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    client.connect.mockImplementationOnce(() => gate);
    const pass = syncAccount(db, masterKey, "account-1", 20, undefined, undefined, undefined).catch(() => undefined);

    try {
      await expect(moveMessage(db, masterKey, "message-1", "archive", undefined, undefined, { syncWaitMs: 60 }))
        .rejects.toThrow(MAILBOX_SYNCING_ERROR);
    } finally {
      // Always release the account so the module-level sync guard cannot leak
      // into the tests that follow.
      releaseConnect();
      await pass;
    }
  });

  it("does not wait when no sync pass is in flight for the account", async () => {
    // The wait path must be transparent for the common case: an idle account
    // proceeds immediately instead of paying the poll interval.
    const started = Date.now();
    await expect(waitForAccountSyncIdle("account-1")).resolves.toBe(true);
    expect(Date.now() - started).toBeLessThan(50);
  });

  it("polls a condition until it holds or the budget runs out", async () => {
    // Keep the server-side budget under the renderer's 30s request timeout so
    // a slow account still returns the real outcome instead of a client abort.
    expect(ACCOUNT_SYNC_WAIT_MS).toBeLessThan(30_000);

    await expect(waitUntil(() => true, 50, 5)).resolves.toBe(true);

    let ready = false;
    setTimeout(() => { ready = true; }, 30);
    await expect(waitUntil(() => ready, 500, 5)).resolves.toBe(true);

    await expect(waitUntil(() => false, 60, 5)).resolves.toBe(false);
  });

  it("keeps a stale move intent blocked when the source UID is absent", async () => {
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    db.prepare(`
      UPDATE messages
      SET pending_move_destination = ?, pending_move_state = 'intent', pending_move_special_use = ?
      WHERE id = ?
    `).run("Archive", "\\Archive", "message-1");
    Object.assign(client, {
      // The source UID is gone: the interrupted MOVE did execute and
      // reconciliation owns the outcome.
      fetch: vi.fn(async function* () { /* no rows */ }),
    });

    await expect(moveMessage(db, masterKey, "message-1", "archive"))
      .rejects.toThrow(PENDING_MOVE_RECONCILIATION_ERROR);
    expect(client.messageMove).not.toHaveBeenCalled();
    const row = db.prepare(`
      SELECT pending_move_destination, pending_move_state
      FROM messages WHERE id = ?
    `).get("message-1");
    expect(row).toEqual({ pending_move_destination: "Archive", pending_move_state: "intent" });
  });

  it("moves a whole batch with one MOVE command and confirms each UIDPLUS result", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-2", "account-1", "INBOX", 43, "Second", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "Archive",
      uidMap: new Map([[42, 84], [43, 85]]),
      uidValidity: 1n,
    });

    const result = await batchMoveMessages(db, masterKey, ["message-1", "message-2"], "archive");

    expect(result.updated).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.failures).toEqual([]);
    expect(result.pendingAccounts).toEqual(new Set());
    // One connection and one RFC 6851 message-set command served the whole
    // batch instead of one MOVE per message.
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.logout).toHaveBeenCalledTimes(1);
    expect(client.messageMove).toHaveBeenCalledTimes(1);
    expect(client.messageMove).toHaveBeenCalledWith([42, 43], "Archive", { uid: true });
    expect(db.prepare("SELECT mailbox, uid, pending_move_destination FROM messages WHERE id = ?").get("message-1"))
      .toEqual({ mailbox: "Archive", uid: 84, pending_move_destination: null });
    expect(db.prepare("SELECT mailbox, uid, pending_move_destination FROM messages WHERE id = ?").get("message-2"))
      .toEqual({ mailbox: "Archive", uid: 85, pending_move_destination: null });
  });

  it("does not bind two moved messages to one destination UID from a malformed COPYUID map", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    const insert = db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const [id, folder, uid] of [["message-2", "INBOX", 43], ["message-3", "INBOX", 44], ["neighbor", "Archive", 84]] as const) {
      insert.run(id, "account-1", folder, uid, id, "Demo", "demo@example.com", "[]", now, "", "", "", "[]", 0, 0, now);
    }
    // COPYUID should provide a one-to-one mapping. If a malformed response maps
    // both source UIDs to 84, confirming both in sequence would delete the first
    // local row as a same-UID destination duplicate.
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "Archive",
      uidMap: new Map([[42, 84], [43, 84], [44, 85]]),
      uidValidity: 1n,
    });

    const result = await batchMoveMessages(db, masterKey, ["message-1", "message-2", "message-3"], "archive");

    expect(result.updated).toBe(1);
    expect(result.failed).toBe(2);
    expect(result.pendingAccounts).toEqual(new Set());
    expect(db.prepare("SELECT id, uid FROM messages WHERE mailbox = 'Archive' ORDER BY uid").all())
      .toEqual([{ id: "neighbor", uid: 84 }, { id: "message-3", uid: 85 }]);
    for (const id of ["message-1", "message-2"]) {
      expect(db.prepare("SELECT mailbox, uid, pending_move_state FROM messages WHERE id = ?").get(id))
        .toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed" });
    }
  });

  it("keeps the destination's same-UID message when a batch response omits UIDVALIDITY", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-2", "account-1", "INBOX", 43, "Second", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("archive-occupant", "account-1", "Archive", 84, "occupant", "Occupant", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    // The provider answered with destination UIDs but no generation, so neither
    // UID can be attributed to an epoch of the destination folder.
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "Archive",
      uidMap: new Map([[42, 84], [43, 85]]),
    });

    const result = await batchMoveMessages(db, masterKey, ["message-1", "message-2"], "archive");

    // Binding by the number alone would delete the row that already owns 84 and
    // report both moves as done; the batch must wait for reconciliation instead.
    expect(result.updated).toBe(0);
    expect(result.failed).toBe(2);
    expect(result.failures.map((failure) => failure.id).sort()).toEqual(["message-1", "message-2"]);
    expect(result.failures.every((failure) => failure.message === MOVE_LOCATION_UNVERIFIED_ERROR)).toBe(true);
    expect(db.prepare("SELECT id FROM messages WHERE mailbox = 'Archive' AND uid = 84").get())
      .toEqual({ id: "archive-occupant" });
    for (const id of ["message-1", "message-2"]) {
      const row = db.prepare("SELECT mailbox, uid, pending_move_state, pending_move_destination FROM messages WHERE id = ?").get(id) as {
        mailbox: string; uid: number; pending_move_state: string; pending_move_destination: string;
      };
      expect(row).toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed", pending_move_destination: "Archive" });
      expect(row.uid).toBeLessThan(0);
    }
  });

  it("keeps the destination's same-UID message when a batch response reports a conflicting generation", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-2", "account-1", "INBOX", 43, "Second", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("archive-occupant", "account-1", "Archive", 84, "occupant", "Occupant", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    // The response names a generation the cache disagrees with: 84 belongs to
    // the epoch the cache recorded, not the one the response describes.
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "Archive",
      uidMap: new Map([[42, 84], [43, 85]]),
      uidValidity: 19n,
    });

    const result = await batchMoveMessages(db, masterKey, ["message-1", "message-2"], "archive");

    expect(result.updated).toBe(0);
    expect(result.failed).toBe(2);
    expect(result.failures.map((failure) => failure.id).sort()).toEqual(["message-1", "message-2"]);
    expect(result.failures.every((failure) => failure.message === MOVE_LOCATION_UNVERIFIED_ERROR)).toBe(true);
    expect(db.prepare("SELECT id FROM messages WHERE mailbox = 'Archive' AND uid = 84").get())
      .toEqual({ id: "archive-occupant" });
    for (const id of ["message-1", "message-2"]) {
      const row = db.prepare("SELECT mailbox, uid, pending_move_state, pending_move_destination FROM messages WHERE id = ?").get(id) as {
        mailbox: string; uid: number; pending_move_state: string; pending_move_destination: string;
      };
      expect(row).toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed", pending_move_destination: "Archive" });
      expect(row.uid).toBeLessThan(0);
    }
  });

  it.each([
    { reason: "folder has no recorded generation", generation: null, uidMap: new Map([[42, 84]]) },
    { reason: "reply assigns the same UID to an unexpected source", generation: "30", uidMap: new Map([[42, 84], [99, 84]]) },
  ])("keeps the destination's same-UID message when a single move's $reason", async ({ generation, uidMap }) => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", generation);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("archive-occupant", "account-1", "Archive", 84, "occupant", "Occupant", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "Archive",
      uidMap,
      uidValidity: 30n,
    });

    const result = await moveMessage(db, masterKey, "message-1", "archive");

    // Binding 84 without an unambiguous identity would overwrite its occupant.
    expect(result.uid).toBeUndefined();
    expect(result).toMatchObject({ destination: "Archive", refreshPending: false, locationUnverified: true });
    expect(db.prepare("SELECT id FROM messages WHERE mailbox = 'Archive' AND uid = 84").get())
      .toEqual({ id: "archive-occupant" });
    const row = db.prepare("SELECT mailbox, uid, pending_move_state FROM messages WHERE id = ?").get("message-1") as {
      mailbox: string; uid: number; pending_move_state: string;
    };
    expect(row).toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed" });
    expect(row.uid).toBeLessThan(0);
  });

  it("keeps the destination's same-UID message when a batch move's folder has no recorded generation", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-2", "account-1", "INBOX", 43, "Second", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("archive-occupant", "account-1", "Archive", 84, "occupant", "Occupant", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "Archive",
      uidMap: new Map([[42, 84], [43, 85]]),
      uidValidity: 30n,
    });

    const result = await batchMoveMessages(db, masterKey, ["message-1", "message-2"], "archive");

    expect(result.updated).toBe(0);
    expect(result.failed).toBe(2);
    expect(result.failures.every((failure) => failure.message === MOVE_LOCATION_UNVERIFIED_ERROR)).toBe(true);
    expect(db.prepare("SELECT id FROM messages WHERE mailbox = 'Archive' AND uid = 84").get())
      .toEqual({ id: "archive-occupant" });
    for (const id of ["message-1", "message-2"]) {
      const row = db.prepare("SELECT mailbox, uid, pending_move_state FROM messages WHERE id = ?").get(id) as {
        mailbox: string; uid: number; pending_move_state: string;
      };
      expect(row).toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed" });
      expect(row.uid).toBeLessThan(0);
    }
  });

  it("confirms mapped entries and reconciles the ones the batch response omits", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-2", "account-1", "INBOX", 43, "Second", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "Archive",
      uidMap: new Map([[42, 84]]),
      uidValidity: 20n,
    });

    const result = await batchMoveMessages(db, masterKey, ["message-1", "message-2"], "archive");

    // Real servers can name only the UIDs they mapped. The mapped entry lands
    // on its proven UID; the omitted one waits for reconciliation.
    expect(result).toMatchObject({ updated: 2, failed: 0 });
    expect(db.prepare("SELECT mailbox, uid, pending_move_state FROM messages WHERE id = ?").get("message-1"))
      .toEqual({ mailbox: "Archive", uid: 84, pending_move_state: null });
    const queued = db.prepare("SELECT mailbox, uid, pending_move_state, pending_move_destination FROM messages WHERE id = ?").get("message-2") as {
      mailbox: string; uid: number; pending_move_state: string; pending_move_destination: string;
    };
    expect(queued).toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed", pending_move_destination: "Archive" });
    expect(queued.uid).toBeLessThan(0);
  });

  it("refuses only the unverified entries of a batch that also omits mappings", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-2", "account-1", "INBOX", 43, "Second", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("archive-occupant", "account-1", "Archive", 84, "occupant", "Occupant", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    // The response names a UID for message-1 but no generation, and omits
    // message-2 entirely: one entry is unverified, the other simply pending.
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "Archive",
      uidMap: new Map([[42, 84]]),
    });

    const result = await batchMoveMessages(db, masterKey, ["message-1", "message-2"], "archive");

    expect(result.updated).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.failures).toEqual([{ id: "message-1", message: MOVE_LOCATION_UNVERIFIED_ERROR }]);
    expect(db.prepare("SELECT id FROM messages WHERE mailbox = 'Archive' AND uid = 84").get())
      .toEqual({ id: "archive-occupant" });
    for (const id of ["message-1", "message-2"]) {
      const row = db.prepare("SELECT mailbox, uid, pending_move_state FROM messages WHERE id = ?").get(id) as {
        mailbox: string; uid: number; pending_move_state: string;
      };
      expect(row).toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed" });
      expect(row.uid).toBeLessThan(0);
    }
  });

  it("removes All Mail / Important mirror rows after a UIDPLUS-confirmed trash move", async () => {
    const now = new Date().toISOString();
    for (const [path, name, specialUse] of [
      ["Trash", "Trash", "\\Trash"],
      ["[Gmail]/所有邮件", "All Mail", "\\All"],
      // Gmail does not expose \Important via LIST special-use; the folder
      // arrives with special_use NULL and must still be recognized as a
      // system view through the [Gmail]/ namespace prefix.
      ["[Gmail]/重要", "Important", null],
      ["Projects", "Projects", null],
    ] as Array<[string, string, string | null]>) {
      db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
        .run("account-1", path, name, specialUse, "1");
    }
    const insert = (id: string, mailbox: string, uid: number, lookup: string | null) => {
      db.prepare(`
        INSERT INTO messages (
          id, account_id, mailbox, uid, remote_id_lookup, subject, from_name, from_address, to_json,
          sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, "account-1", mailbox, uid, lookup, "Subject", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    };
    insert("mirror-all", "[Gmail]/所有邮件", 777, "lookup-1");
    insert("mirror-important", "[Gmail]/重要", 555, "lookup-1");
    insert("mirror-projects", "Projects", 333, "lookup-1");
    db.prepare("UPDATE messages SET remote_id_lookup = ? WHERE id = ?").run("lookup-1", "message-1");
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "Trash",
      uidMap: new Map([[42, 84]]),
      uidValidity: 1n,
    });

    const result = await batchMoveMessages(db, masterKey, ["message-1"], "trash");

    expect(result.updated).toBe(1);
    expect(result.failed).toBe(0);
    // The moved row itself was rebound to Trash with its UIDPLUS UID.
    expect(db.prepare("SELECT mailbox, uid FROM messages WHERE id = ?").get("message-1"))
      .toEqual({ mailbox: "Trash", uid: 84 });
    // Gmail's \All and \Important views exclude trashed messages, so the
    // cached mirror rows must disappear immediately instead of waiting for
    // the slow remote-deletion probe sweep.
    expect(db.prepare("SELECT 1 FROM messages WHERE id = ?").get("mirror-all")).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM messages WHERE id = ?").get("mirror-important")).toBeUndefined();
    // Custom-label folders keep their membership on trashed messages.
    expect(db.prepare("SELECT 1 FROM messages WHERE id = ?").get("mirror-projects")).toBeDefined();
    // The counts are derived, so the assertion is no longer "a counter was
    // nudged by -1" but the stronger "the folder the app reports no longer
    // contains rows that just disappeared" (contract §3.6, I4). Each folder
    // held exactly its one mirror row, so a surviving row would read 1.
    const folderTotal = (path: string): number =>
      (db.prepare("SELECT COUNT(*) AS count FROM messages WHERE account_id = ? AND effective_mailbox = ?")
        .get("account-1", path) as { count: number }).count;
    expect(folderTotal("[Gmail]/所有邮件")).toBe(0);
    expect(folderTotal("[Gmail]/重要")).toBe(0);
    expect(folderTotal("Projects")).toBe(1);
  });

  it("keeps system-view mirror rows when the move target is not trash", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "[Gmail]/所有邮件", "All Mail", "\\All", "1");
    for (const [id, mailbox, uid, lookup] of [
      ["mirror-all", "[Gmail]/所有邮件", 777, "lookup-1"],
    ] as Array<[string, string, number, string | null]>) {
      db.prepare(`
        INSERT INTO messages (
          id, account_id, mailbox, uid, remote_id_lookup, subject, from_name, from_address, to_json,
          sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, "account-1", mailbox, uid, lookup, "Subject", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    }
    db.prepare("UPDATE messages SET remote_id_lookup = ? WHERE id = ?").run("lookup-1", "message-1");
    client.messageMove.mockResolvedValueOnce({
      path: "INBOX",
      destination: "[Gmail]/所有邮件",
      uidMap: new Map([[42, 84]]),
      uidValidity: 1n,
    });

    const result = await batchMoveMessages(db, masterKey, ["message-1"], "archive");

    expect(result.updated).toBe(1);
    expect(result.failed).toBe(0);
    expect(db.prepare("SELECT 1 FROM messages WHERE id = ?").get("mirror-all")).toBeDefined();
    // The folder now reads two rows, and both are real placements: the surviving
    // mirror row, and the moved message itself, which the confirm rebound to this
    // destination. The fixture used to seed a fabricated 875 and assert it was not
    // decremented -- the same claim about a number that no longer exists, and one
    // that could not have told the two rows apart.
    expect(folderTotal(db, "[Gmail]/所有邮件")).toBe(2);
  });

  it("treats a move into the folder the message already lives in as an idempotent no-op", async () => {
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Trash", "Trash", "\\Trash", "1");
    db.prepare("UPDATE messages SET mailbox = ?, uid = ? WHERE id = ?").run("Trash", 84, "message-1");

    await expect(moveMessage(db, masterKey, "message-1", "trash"))
      .resolves.toEqual({ accountId: "account-1", destination: "Trash", refreshPending: false });

    // No provider round-trip at all, and the derived badges follow the row.
    expect(client.connect).not.toHaveBeenCalled();
    expect(client.messageMove).not.toHaveBeenCalled();
    expect(db.prepare("SELECT mailbox, uid FROM messages WHERE id = ?").get("message-1"))
      .toEqual({ mailbox: "Trash", uid: 84 });
    expect(folderBadge(db, "Trash")).toEqual({ total: 1, unseen: 0 });
  });

  it("counts a whole already-trashed batch as moved without touching the provider", async () => {
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Trash", "Trash", "\\Trash", "1");
    db.prepare("UPDATE messages SET mailbox = ?, uid = ? WHERE id = ?").run("Trash", 84, "message-1");
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-2", "account-1", "Trash", 85, "Second", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);

    const result = await batchMoveMessages(db, masterKey, ["message-1", "message-2"], "trash");

    expect(result.updated).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.failures).toEqual([]);
    expect(client.connect).not.toHaveBeenCalled();
    expect(client.messageMove).not.toHaveBeenCalled();
  });

  it("clears claimed intents when the provider refuses the whole message set", async () => {    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-2", "account-1", "INBOX", 43, "Second", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    client.messageMove.mockResolvedValueOnce(false);

    const result = await batchMoveMessages(db, masterKey, ["message-1", "message-2"], "archive");

    expect(result.updated).toBe(0);
    expect(result.failed).toBe(2);
    expect(result.failures).toEqual([
      { id: "message-1", message: "邮件服务器未确认移动操作，请稍后重试。" },
      { id: "message-2", message: "邮件服务器未确认移动操作，请稍后重试。" },
    ]);
    expect(client.messageMove).toHaveBeenCalledTimes(1);
    // The refused message set left both source rows untouched with no intent.
    for (const id of ["message-1", "message-2"]) {
      const row = db.prepare("SELECT mailbox, uid, pending_move_destination, pending_move_state FROM messages WHERE id = ?").get(id);
      expect(row).toMatchObject({ mailbox: "INBOX", pending_move_destination: null, pending_move_state: null });
    }
  });

  it("keeps an entry blocked when its intent cannot be claimed and still moves the rest", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("message-2", "account-1", "INBOX", 43, "Second", "Demo", "demo@example.com", "[]", now, "", "", "", JSON.stringify([]), 0, 0, now);
    // message-2 carries an intent left by an interrupted transfer; the probe
    // proves its source UID is gone, so reconciliation owns the outcome and
    // the entry stays blocked while message-1 still moves.
    db.prepare(`
      UPDATE messages
      SET pending_move_destination = 'Archive', pending_move_state = 'intent',
          pending_move_candidate_uid = NULL, pending_move_special_use = NULL
      WHERE id = ?
    `).run("message-2");
    client.fetch = vi.fn(async function* () { /* no rows: source UID absent */ });
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Archive", uidMap: new Map([[42, 84]]), uidValidity: 1n });

    const result = await batchMoveMessages(db, masterKey, ["message-1", "message-2"], "archive");

    expect(result.updated).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.failures).toEqual([{ id: "message-2", message: PENDING_MOVE_RECONCILIATION_ERROR }]);
    expect(client.fetch).toHaveBeenCalledWith([43], { uid: true }, { uid: true });
    // Only message-1 reached the provider command.
    expect(client.messageMove).toHaveBeenCalledTimes(1);
    expect(client.messageMove).toHaveBeenCalledWith([42], "Archive", { uid: true });
    // The blocked entry keeps its durable intent for the reconciling sync.
    const blocked = db.prepare("SELECT pending_move_destination, pending_move_state FROM messages WHERE id = ?").get("message-2");
    expect(blocked).toEqual({ pending_move_destination: "Archive", pending_move_state: "intent" });
  });

  it("falls back to pending reconciliation when the server lacks UIDPLUS", async () => {
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Archive", uidMap: new Map() });

    const result = await batchMoveMessages(db, masterKey, ["message-1"], "archive");

    expect(result.updated).toBe(1);
    expect(result.failed).toBe(0);
    expect(client.messageMove).toHaveBeenCalledTimes(1);
    // The row is kept durable at the source mailbox with a local pending UID
    // and a 'confirmed' intent; a later sync reconciles the exact remote id.
    const row = db.prepare("SELECT mailbox, uid, pending_move_destination, pending_move_state FROM messages WHERE id = ?").get("message-1");
    expect(row).toEqual({
      mailbox: "INBOX",
      uid: -42,
      pending_move_destination: "Archive",
      pending_move_state: "confirmed",
    });
  });

  it("reconciles an Archive target in the same pass after a custom source UID is proven absent", async () => {
    const projects = { path: "Projects", name: "Projects", listed: true, flags: new Set<string>() };
    const archive = { path: "Archive", name: "Archive", listed: true, flags: new Set<string>(), specialUse: "\\Archive" };
    const source = Buffer.from("Subject: Custom folder source\r\n\r\nBody");
    let activeMailbox = "";
    const selectMailbox = (path: string) => {
      activeMailbox = path;
      Object.assign(client, {
        mailbox: path === "Archive"
          ? { exists: 1, uidValidity: 1n }
          : { exists: 42, uidValidity: 1n },
      });
    };
    client.getMailboxLock.mockImplementation(async (path: string) => {
      selectMailbox(path);
      return lock;
    });
    const initialFetch = vi.fn(async function* (_range: unknown, query: { source?: unknown }) {
      if (activeMailbox !== "Projects") return;
      if (query.source) {
        yield {
          uid: 42,
          emailId: "custom-folder-source",
          flags: new Set(["\\Seen"]),
          internalDate: new Date("2026-07-22T00:00:00.000Z"),
          size: source.length,
          source,
        };
        return;
      }
      yield { uid: 42, emailId: "custom-folder-source", flags: new Set(["\\Seen"]) };
    });
    Object.assign(client, {
      list: vi.fn(async () => [projects]),
      status: vi.fn(async () => ({ messages: 42, unseen: 0 })),
      fetch: initialFetch,
    });

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 1 });
    const sourceRow = db.prepare("SELECT * FROM messages WHERE account_id = ? AND mailbox = ? AND uid = ?")
      .get("account-1", "Projects", 42) as MessageStorageRow;
    expect(sourceRow.remote_id_lookup).toEqual(expect.stringMatching(/^h1\./));
    db.prepare(`
      UPDATE messages
      SET pending_move_destination = ?, pending_move_state = 'intent', pending_move_special_use = ?
      WHERE id = ?
    `).run("Archive", "\\Archive", sourceRow.id);

    const lockedPaths: string[] = [];
    client.getMailboxLock.mockImplementation(async (path: string) => {
      lockedPaths.push(path);
      activeMailbox = path;
      Object.assign(client, {
        mailbox: path === "Archive"
          ? { exists: 1, uidValidity: 1n }
          : { exists: 0, uidValidity: 1n },
      });
      return lock;
    });
    const recoveryFetch = vi.fn(async function* (_range: unknown, query: { source?: unknown }) {
      if (activeMailbox !== "Archive" || query.source) return;
      yield { uid: 84, emailId: "custom-folder-source", flags: new Set(["\\Seen"]) };
    });
    Object.assign(client, {
      list: vi.fn(async () => [projects, archive]),
      status: vi.fn(async (path: string) => ({ messages: path === "Archive" ? 1 : 0, unseen: 0 })),
      fetch: recoveryFetch,
    });

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 2, failedFolders: 0 });

    // Archive is intentionally synchronized first, before the custom source
    // folder proves the old UID absent.
    expect(lockedPaths).toEqual(["Archive", "Projects"]);
    const reconciled = db.prepare(`
      SELECT mailbox, uid, pending_move_destination, pending_move_state, pending_move_candidate_uid
      FROM messages WHERE id = ?
    `).get(sourceRow.id);
    expect(reconciled).toEqual({
      mailbox: "Archive",
      uid: 84,
      pending_move_destination: null,
      pending_move_state: null,
      pending_move_candidate_uid: null,
    });
    expect(messagePayloadForRow(db.prepare("SELECT * FROM messages WHERE id = ?").get(sourceRow.id) as MessageStorageRow, masterKey))
      .toMatchObject({ subject: "Custom folder source" });
  });

  it("recovers a prewritten intent from a cached destination outside the rolling sync window after a lost MOVE response", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const archive = { path: "Archive", name: "Archive", listed: true, flags: new Set<string>(), specialUse: "\\Archive" };
    const emailId = "move-before-confirmation";
    const source = Buffer.from("Subject: Recoverable intent\r\n\r\nBody");
    const initialFetch = vi.fn(async function* (_range: unknown, query: { source?: unknown }) {
      if (query.source) {
        yield { uid: 42, emailId, flags: new Set(["\\Seen"]), source };
        return;
      }
      yield { uid: 42, emailId, flags: new Set(["\\Seen"]) };
    });
    Object.assign(client, {
      mailbox: { exists: 42, uidValidity: 1n },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch: initialFetch,
    });
    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 1 });
    const sourceRow = db.prepare("SELECT * FROM messages WHERE account_id = ? AND mailbox = ? AND uid = ?")
      .get("account-1", "INBOX", 42) as MessageStorageRow;
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "cached-archive-copy", "account-1", "Archive", 1, sourceRow.remote_id_lookup, "Recoverable intent", "Demo", "demo@example.com", "[]",
      now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );
    client.messageMove.mockImplementationOnce(async () => {
      expect(db.prepare(`
        SELECT pending_move_destination, pending_move_state, pending_move_candidate_uid
        FROM messages WHERE id = ?
      `).get(sourceRow.id)).toEqual({
        pending_move_destination: "Archive",
        pending_move_state: "intent",
        pending_move_candidate_uid: 1,
      });
      // The provider completed MOVE, but the response was lost before this
      // process could persist its post-command confirmation.
      throw new Error("socket closed after the server accepted MOVE");
    });

    await expect(moveMessage(db, masterKey, sourceRow.id, "archive"))
      .resolves.toEqual({ accountId: "account-1", destination: "Archive", refreshPending: true, uncertain: true });
    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("cached-archive-copy"))
      .toEqual({ id: "cached-archive-copy" });

    const recoveryFetch = vi.fn(async function* (range: unknown, query: { source?: unknown }) {
      if (Array.isArray(range) && range.includes(42)) return;
      if (Array.isArray(range) && range.includes(1)) {
        yield { uid: 1, emailId, flags: new Set(["\\Seen"]) };
        return;
      }
      if (query.source) return;
    });
    client.getMailboxLock.mockImplementation(async (path: string) => {
      Object.assign(client, {
        mailbox: path === "INBOX"
          ? { exists: 0, uidValidity: 1n }
          : { exists: 1_000, uidValidity: 1n },
      });
      return lock;
    });
    Object.assign(client, {
      list: vi.fn(async () => [inbox, archive]),
      status: vi.fn(async (path: string) => path === "INBOX"
        ? { messages: 0, unseen: 0 }
        : { messages: 1_000, unseen: 0 }),
      fetch: recoveryFetch,
    });

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 2 });

    const reconciled = db.prepare("SELECT * FROM messages WHERE id = ?").get(sourceRow.id) as MessageStorageRow;
    expect(reconciled).toMatchObject({
      mailbox: "Archive",
      uid: 1,
      pending_move_destination: null,
      pending_move_state: null,
      pending_move_candidate_uid: null,
    });
    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("cached-archive-copy")).toBeUndefined();
    expect(recoveryFetch).toHaveBeenCalledWith([42], { uid: true }, { uid: true });
    expect(recoveryFetch).toHaveBeenCalledWith([1], expect.objectContaining({ uid: true, flags: true }), { uid: true });
  });

  it("keeps an encrypted source row durable and blocks old-UID actions when a server omits UIDPLUS", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "[Gmail]/All Mail", "All Mail", "\\All", "1");
    db.prepare("UPDATE messages SET remote_id_lookup = ? WHERE id = ?").run("h1.same-message", "message-1");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, all_mail_archived, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "all-mail-copy", "account-1", "[Gmail]/All Mail", 84, "h1.same-message", 0, "All Mail copy", "Demo", "demo@example.com", "[]",
      now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );
    migrateMessageStorage(db, masterKey);
    const before = db.prepare("SELECT * FROM messages WHERE id = ?").get("message-1") as MessageStorageRow;
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "[Gmail]/All Mail" });

    const result = await moveMessage(db, masterKey, "message-1", "archive");

    expect(result).toEqual({ accountId: "account-1", destination: "[Gmail]/All Mail", refreshPending: true });
    const pending = db.prepare("SELECT * FROM messages WHERE id = ?").get("message-1") as MessageStorageRow;
    expect(pending).toMatchObject({
      mailbox: "INBOX",
      uid: -42,
      remote_id_lookup: "h1.same-message",
      all_mail_archived: 1,
      pending_move_destination: "[Gmail]/All Mail",
      pending_move_state: "confirmed",
      pending_move_candidate_uid: 84,
      pending_move_special_use: "\\All",
      encrypted_payload: before.encrypted_payload,
    });
    expect(messagePayloadForRow(pending, masterKey)).toMatchObject({ subject: "Subject" });
    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("all-mail-copy")).toBeUndefined();
    expect(folderBadge(db, "INBOX")).toEqual({ total: 0, unseen: 0 });
    expect(folderBadge(db, "[Gmail]/All Mail")).toEqual({ total: 1, unseen: 0 });
    await expect(updateMessageFlags(db, masterKey, "message-1", { flagged: true }))
      .rejects.toThrow("邮件正在同步移动后的新位置，请稍后重试。");
    await expect(moveMessage(db, masterKey, "message-1", "archive"))
      .rejects.toThrow("邮件正在同步移动后的新位置，请稍后重试。");
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    expect(client.messageMove).toHaveBeenCalledTimes(1);
  });

  it("settles a confirmed no-UIDPLUS move without a stable provider ID as a read-only local snapshot", async () => {
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    migrateMessageStorage(db, masterKey);
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Archive" });

    await expect(moveMessage(db, masterKey, "message-1", "archive"))
      .resolves.toEqual({ accountId: "account-1", destination: "Archive", refreshPending: false, locationUnverified: true });

    const retained = db.prepare("SELECT * FROM messages WHERE id = ?").get("message-1") as MessageStorageRow;
    expect(retained).toMatchObject({
      mailbox: "INBOX",
      uid: -42,
      remote_id_lookup: null,
      pending_move_destination: "Archive",
      pending_move_state: "confirmed",
      pending_move_candidate_uid: null,
      pending_move_special_use: "\\Archive",
    });
    expect(hasPendingMove(retained)).toBe(false);
    expect(hasUnverifiedMoveLocation(retained)).toBe(true);
    expect(messagePayloadForRow(retained, masterKey)).toMatchObject({ subject: "Subject" });

    await expect(updateMessageFlags(db, masterKey, "message-1", { flagged: true }))
      .rejects.toThrow(MOVE_LOCATION_UNVERIFIED_ERROR);
    await expect(moveMessage(db, masterKey, "message-1", "trash"))
      .rejects.toThrow(MOVE_LOCATION_UNVERIFIED_ERROR);
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    expect(client.messageMove).toHaveBeenCalledTimes(1);
  });

  it("reconciles a cached no-UIDPLUS destination outside the rolling sync window", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const archive = { path: "Archive", name: "Archive", listed: true, flags: new Set<string>(), specialUse: "\\Archive" };
    const source = Buffer.from("Subject: Candidate source\r\n\r\nBody");
    const initialFetch = vi.fn(async function* (_range: unknown, query: { source?: unknown }) {
      if (query.source) {
        yield { uid: 42, emailId: "candidate-source-id", flags: new Set(["\\Seen"]), source };
        return;
      }
      yield { uid: 42, emailId: "candidate-source-id", flags: new Set(["\\Seen"]) };
    });
    Object.assign(client, {
      mailbox: { exists: 42, uidValidity: 1n },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch: initialFetch,
    });
    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 1 });
    const sourceRow = db.prepare("SELECT * FROM messages WHERE account_id = ? AND mailbox = ? AND uid = ?")
      .get("account-1", "INBOX", 42) as MessageStorageRow;
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "old-archive-copy", "account-1", "Archive", 1, sourceRow.remote_id_lookup, "Candidate source", "Demo", "demo@example.com", "[]",
      now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Archive" });

    await expect(moveMessage(db, masterKey, sourceRow.id, "archive"))
      .resolves.toEqual({ accountId: "account-1", destination: "Archive", refreshPending: true });
    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("old-archive-copy")).toBeUndefined();
    expect(db.prepare("SELECT pending_move_candidate_uid FROM messages WHERE id = ?").get(sourceRow.id))
      .toEqual({ pending_move_candidate_uid: 1 });

    const destinationFetch = vi.fn(async function* (range: unknown, query: { source?: unknown }) {
      if (Array.isArray(range) && range.includes(1)) {
        yield { uid: 1, emailId: "candidate-source-id", flags: new Set(["\\Seen"]) };
        return;
      }
      if (query.source) return;
    });
    Object.assign(client, {
      mailbox: { exists: 1_000, uidValidity: 1n },
      list: vi.fn(async () => [archive]),
      status: vi.fn(async () => ({ messages: 1_000, unseen: 0 })),
      fetch: destinationFetch,
    });

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 1 });

    const reconciled = db.prepare("SELECT * FROM messages WHERE id = ?").get(sourceRow.id) as MessageStorageRow;
    expect(reconciled).toMatchObject({
      mailbox: "Archive",
      uid: 1,
      pending_move_destination: null,
      pending_move_candidate_uid: null,
      pending_move_special_use: null,
    });
    expect(destinationFetch).toHaveBeenCalledWith([1], expect.objectContaining({ uid: true, flags: true }), { uid: true });
  });

  it("confirms a move's destination position without overwriting a pending flags target", async () => {
    const archive = { path: "Archive", name: "Archive", listed: true, flags: new Set<string>(), specialUse: "\\Archive" };
    const lookup = remoteIdLookup(masterKey, "account-1", "move-and-flag-id");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    // The two local intents one message can hold at once: a move UIDPLUS already
    // confirmed (waiting for the destination copy to be observed), and a read
    // whose push has not settled. The target is `\Seen`; the provider still
    // reports the flags from before that write.
    db.prepare(`
      UPDATE messages
      SET remote_id_lookup = ?,
          payload_metadata_ready = 1,
          pending_move_destination = 'Archive',
          pending_move_state = 'confirmed',
          pending_move_candidate_uid = 84,
          pending_move_special_use = '\\Archive',
          flags_json = ?,
          pending_flags_push = 1,
          pending_flags_base_json = ?
      WHERE id = 'message-1'
    `).run(lookup, JSON.stringify(["\\Seen"]), JSON.stringify([]));
    const fetch = vi.fn(async function* (range: unknown, query: { source?: unknown }) {
      if (Array.isArray(range) && range.includes(84)) {
        yield { uid: 84, emailId: "move-and-flag-id", flags: new Set<string>() };
        return;
      }
      if (query.source) return;
      // Both the candidate probe and the rolling window see the newest UID.
      yield { uid: 84, emailId: "move-and-flag-id", flags: new Set<string>() };
    });
    Object.assign(client, {
      mailbox: { exists: 1, uidValidity: 1n },
      list: vi.fn(async () => [archive]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch,
    });

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 1, failedFolders: 0 });

    // The move half lands — mailbox, uid and the cleared goal — while every
    // column of the flags intent survives: `flags_json` is still the target, the
    // marker still says so, and the baseline is still there for a refused push
    // to roll back to.
    expect(db.prepare(`
      SELECT mailbox, uid, pending_move_destination, pending_move_state,
             flags_json, pending_flags_push, pending_flags_base_json
      FROM messages WHERE id = 'message-1'
    `).get()).toEqual({
      mailbox: "Archive",
      uid: 84,
      pending_move_destination: null,
      pending_move_state: null,
      flags_json: JSON.stringify(["\\Seen"]),
      pending_flags_push: 1,
      pending_flags_base_json: JSON.stringify([]),
    });
  });

  it("reconciles a pending move only after an exact opaque remote identity and preserves payload AAD", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const archive = { path: "[Gmail]/All Mail", name: "All Mail", listed: true, flags: new Set<string>(), specialUse: "\\All" };
    const source = Buffer.from([
      "From: sender@example.com",
      "To: demo@example.com",
      "Message-ID: <opaque-source@example.com>",
      "Subject: Same visible content",
      "",
      "The same body must not be used as a move identity.",
    ].join("\r\n"));
    let activeMailbox = "";
    const fetchFor = (emailId: string, uid: number, labels?: Set<string>) => vi.fn(async function* (_range: unknown, query: { source?: unknown }) {
      if (query.source) {
        yield {
          uid,
          emailId,
          flags: new Set(["\\Seen"]),
          ...(labels ? { labels } : {}),
          internalDate: new Date("2026-07-22T00:00:00.000Z"),
          size: source.length,
          source,
        };
        return;
      }
      yield { uid, emailId, flags: new Set(["\\Seen"]), ...(labels ? { labels } : {}) };
    });
    client.getMailboxLock.mockImplementation(async (path: string) => {
      activeMailbox = path;
      return lock;
    });
    Object.assign(client, {
      mailbox: { exists: 42, uidValidity: 1n },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch: fetchFor("opaque-source-id", 42),
    });

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 1 });
    expect(activeMailbox).toBe("INBOX");
    const sourceRow = db.prepare("SELECT * FROM messages WHERE account_id = ? AND mailbox = ? AND uid = ?")
      .get("account-1", "INBOX", 42) as MessageStorageRow;
    expect(sourceRow.remote_id_lookup).toEqual(expect.stringMatching(/^h1\./));
    db.prepare("UPDATE messages SET uid = ?, pending_move_destination = ?, pending_move_special_use = ?, all_mail_archived = ? WHERE id = ?")
      .run(-42, "[Gmail]/All Mail", "\\All", 1, sourceRow.id);

    Object.assign(client, {
      mailbox: { exists: 84, uidValidity: 1n },
      list: vi.fn(async () => [archive]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch: fetchFor("different-remote-id", 84),
    });
    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 1 });

    const stillPending = db.prepare("SELECT * FROM messages WHERE id = ?").get(sourceRow.id) as MessageStorageRow;
    expect(stillPending).toMatchObject({ mailbox: "INBOX", uid: -42, pending_move_destination: "[Gmail]/All Mail" });
    expect(messagePayloadForRow(stillPending, masterKey)).toMatchObject({ subject: "Same visible content" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE account_id = ? AND mailbox = ?").get("account-1", "[Gmail]/All Mail"))
      .toEqual({ count: 1 });

    Object.assign(client, {
      mailbox: { exists: 85, uidValidity: 1n },
      list: vi.fn(async () => [archive]),
      status: vi.fn(async () => ({ messages: 2, unseen: 0 })),
      fetch: fetchFor("opaque-source-id", 85, new Set(["\\Inbox"])),
    });
    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 1 });

    const awaitingLabelUpdate = db.prepare("SELECT * FROM messages WHERE id = ?").get(sourceRow.id) as MessageStorageRow;
    expect(awaitingLabelUpdate).toMatchObject({
      mailbox: "INBOX",
      uid: -42,
      pending_move_destination: "[Gmail]/All Mail",
      all_mail_archived: 1,
    });

    Object.assign(client, {
      mailbox: { exists: 85, uidValidity: 1n },
      list: vi.fn(async () => [archive]),
      status: vi.fn(async () => ({ messages: 2, unseen: 0 })),
      // Some IMAP servers expose \All but not Gmail label state. The MOVE
      // itself is already confirmed, so an exact identity can complete it.
      fetch: fetchFor("opaque-source-id", 85),
    });
    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ folders: 1 });

    const reconciled = db.prepare("SELECT * FROM messages WHERE id = ?").get(sourceRow.id) as MessageStorageRow;
    expect(reconciled).toMatchObject({
      mailbox: "[Gmail]/All Mail",
      uid: 85,
      pending_move_destination: null,
      all_mail_archived: 1,
    });
    expect(messagePayloadForRow(reconciled, masterKey)).toMatchObject({ subject: "Same visible content" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE account_id = ? AND mailbox = ?").get("account-1", "[Gmail]/All Mail"))
      .toEqual({ count: 2 });
  });

  it("allocates a collision-free pending UID after UIDVALIDITY reuse", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "1");
    // A stable provider identity keeps this MOVE eligible for later exact
    // reconciliation; the no-identity terminal state is covered separately.
    db.prepare("UPDATE messages SET remote_id_lookup = ? WHERE id = ?")
      .run("h1.collision-safe-source", "message-1");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_move_destination, pending_move_special_use,
        subject, from_name, from_address, to_json, sent_at, snippet, text_body, html_body,
        flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "old-pending-move", "account-1", "INBOX", -42, "Archive", "\\Archive",
      "Older pending move", "Demo", "demo@example.com", "[]", now, "", "", "", "[\"\\\\Seen\"]", 0, 0, now,
    );
    client.messageMove.mockResolvedValueOnce({ path: "INBOX", destination: "Archive" });

    await expect(moveMessage(db, masterKey, "message-1", "archive"))
      .resolves.toEqual({ accountId: "account-1", destination: "Archive", refreshPending: true });

    expect(db.prepare("SELECT uid, pending_move_destination FROM messages WHERE id = ?").get("message-1"))
      .toEqual({ uid: -43, pending_move_destination: "Archive" });
    expect(db.prepare("SELECT uid FROM messages WHERE id = ?").get("old-pending-move"))
      .toEqual({ uid: -42 });
  });

  it("stores opaque provider identities and Gmail label-derived archive state for All Mail", async () => {
    const allMail = { path: "[Gmail]/All Mail", name: "All Mail", listed: true, flags: new Set<string>(), specialUse: "\\All" };
    const inboxSource = Buffer.from("Subject: Inbox copy\r\n\r\nInbox body");
    const archivedSource = Buffer.from("Subject: Archived copy\r\n\r\nArchived body");
    const fetch = vi.fn(async function* (_range: unknown, query: { source?: unknown; flags?: boolean }) {
      if (query.source) {
        yield { uid: 5, emailId: "gmail-inbox-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Inbox"]), source: inboxSource };
        yield { uid: 6, emailId: "gmail-archived-copy", flags: new Set(["\\Seen"]), labels: new Set<string>(), source: archivedSource };
        yield { uid: 7, emailId: "gmail-sent-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Sent"]), source: archivedSource };
        yield { uid: 8, emailId: "gmail-draft-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Draft"]), source: archivedSource };
        yield { uid: 9, emailId: "gmail-trash-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Trash"]), source: archivedSource };
        yield { uid: 10, emailId: "gmail-spam-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Spam"]), source: archivedSource };
        yield { uid: 11, emailId: "gmail-junk-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Junk"]), source: archivedSource };
        return;
      }
      yield { uid: 5, emailId: "gmail-inbox-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Inbox"]) };
      yield { uid: 6, emailId: "gmail-archived-copy", flags: new Set(["\\Seen"]), labels: new Set<string>() };
      yield { uid: 7, emailId: "gmail-sent-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Sent"]) };
      yield { uid: 8, emailId: "gmail-draft-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Draft"]) };
      yield { uid: 9, emailId: "gmail-trash-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Trash"]) };
      yield { uid: 10, emailId: "gmail-spam-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Spam"]) };
      yield { uid: 11, emailId: "gmail-junk-copy", flags: new Set(["\\Seen"]), labels: new Set(["\\Junk"]) };
    });
    Object.assign(client, {
      mailbox: { exists: 7, uidValidity: 1n },
      list: vi.fn(async () => [allMail]),
      status: vi.fn(async () => ({ messages: 7, unseen: 0 })),
      fetch,
    });

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ synced: 7, folders: 1 });

    const rows = db.prepare(`
      SELECT uid, remote_id_lookup, all_mail_archived
      FROM messages WHERE account_id = ? AND mailbox = ? ORDER BY uid
    `).all("account-1", "[Gmail]/All Mail") as Array<{
      uid: number;
      remote_id_lookup: string | null;
      all_mail_archived: number | null;
    }>;
    expect(rows).toEqual([
      { uid: 5, remote_id_lookup: expect.stringMatching(/^h1\./), all_mail_archived: 0 },
      { uid: 6, remote_id_lookup: expect.stringMatching(/^h1\./), all_mail_archived: 1 },
      { uid: 7, remote_id_lookup: expect.stringMatching(/^h1\./), all_mail_archived: 0 },
      { uid: 8, remote_id_lookup: expect.stringMatching(/^h1\./), all_mail_archived: 0 },
      { uid: 9, remote_id_lookup: expect.stringMatching(/^h1\./), all_mail_archived: 0 },
      { uid: 10, remote_id_lookup: expect.stringMatching(/^h1\./), all_mail_archived: 0 },
      { uid: 11, remote_id_lookup: expect.stringMatching(/^h1\./), all_mail_archived: 0 },
    ]);
    expect(rows.map((row) => row.remote_id_lookup).join("\n")).not.toContain("gmail-");
    const windowCall = fetch.mock.calls.find(([, query]) => query.flags);
    expect(windowCall?.[1]).toMatchObject({ labels: true });
  });

  it.each([
    { count: 11, limit: 200 },
    { count: 26, limit: 20 },
  ])("uses the latest actual UIDs after a mailbox reset ($count messages, limit $limit)", async ({ count, limit }) => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const remoteUids = Array.from({ length: count }, (_, index) => 1 + index * 100);
    const windowUids = remoteUids.slice(-limit);
    const arrivalUid = remoteUids.at(-1)! + 1;
    db.prepare("UPDATE folders SET uid_validity = '1' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    const fetch = vi.fn(async function* (range: unknown, query: { source?: unknown; flags?: boolean }, options?: { uid?: boolean }) {
      if (!options?.uid) {
        expect(query).toEqual({ uid: true });
        expect(range).toBe(`${Math.max(1, count - limit + 1)}:*`);
        for (const uid of windowUids) yield { uid };
        return;
      }
      if (query.source) {
        expect(Array.isArray(range)).toBe(true);
        for (const uid of range as number[]) {
          const source = Buffer.from(`Subject: Window ${uid}\r\n\r\nBody ${uid}`);
          yield {
            uid,
            emailId: `window-${uid}`,
            flags: new Set<string>(),
            internalDate: new Date("2026-07-22T00:00:00.000Z"),
            size: source.length,
            source,
          };
        }
        return;
      }
      // A message arriving after discovery must wait for the next pass.
      const [first, last] = String(range).split(":");
      for (const uid of [...remoteUids, arrivalUid].filter((uid) => uid >= Number(first) && uid <= Number(last))) {
        yield { uid, emailId: `window-${uid}`, flags: new Set<string>() };
      }
    });
    Object.assign(client, {
      mailbox: { exists: count, uidValidity: 2n },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: count, unseen: 0 })),
      fetch,
    });

    await expect(syncAccount(db, masterKey, "account-1", limit)).resolves.toMatchObject({
      folders: 1, failedFolders: 0, synced: windowUids.length, limitReached: count > limit,
    });
    expect(fetch).toHaveBeenCalledWith(
      `${windowUids[0]}:${windowUids.at(-1)}`, expect.objectContaining({ uid: true, flags: true }), { uid: true },
    );
    const rows = db.prepare("SELECT uid FROM messages WHERE account_id = ? AND mailbox = ? ORDER BY uid")
      .all("account-1", "INBOX") as Array<{ uid: number }>;
    expect(rows.map((row) => row.uid)).toEqual(windowUids);
  });

  it("verifies a sent submission only after an exact Message-ID match in the provider Sent mailbox", async () => {
    const targetMessageId = "<submission-42@example.com>";
    const sent = { path: "Sent", name: "Sent", listed: true, flags: new Set<string>(), specialUse: "\\Sent" };
    Object.assign(client, {
      list: vi.fn(async () => [sent]),
      search: vi.fn(async () => [81, 82]),
      fetchOne: vi.fn(async (uid: number) => ({
        envelope: { messageId: uid === 82 ? targetMessageId : "<different@example.com>" },
      })),
    });

    await expect(verifySubmissionInSentMailbox(db, masterKey, "account-1", targetMessageId)).resolves.toBe(true);
    expect(client.search).toHaveBeenCalledWith({ header: { "Message-ID": targetMessageId } }, { uid: true });
    expect(client.fetchOne).toHaveBeenCalledWith(81, { envelope: true }, { uid: true });
    expect(client.fetchOne).toHaveBeenCalledWith(82, { envelope: true }, { uid: true });
  });

  it("automatically promotes an SMTP-accepted submission after the background Sent check finds it", async () => {
    const prepared = prepareSubmission(db, masterKey, {
      accountId: "account-1",
      accountEmail: "demo@example.com",
      idempotencyKey: "sub_background_sent_check",
      request: {
        to: ["recipient@example.com"],
        subject: "Background confirmation",
        text: "Body",
        attachmentTokens: [],
      },
    });
    markSubmissionSubmitted(db, masterKey, prepared.submission.id, prepared.submission.messageId);
    const sent = { path: "Sent", name: "Sent", listed: true, flags: new Set<string>(), specialUse: "\\Sent" };
    Object.assign(client, {
      list: vi.fn(async () => [sent]),
      search: vi.fn(async () => [91]),
      fetchOne: vi.fn(async () => ({ envelope: { messageId: prepared.submission.messageId } })),
    });

    scheduleSentSubmissionVerification(db, masterKey, prepared.submission.id);

    await vi.waitFor(() => {
      expect(submissionForId(db, masterKey, prepared.submission.id)?.deliveryStatus).toBe("confirmed");
    }, { timeout: 10_000 });
  });

  it("clears the sync guard and records an error when OAuth token acquisition fails", async () => {
    imapClientForAccount.mockRejectedValue(Object.assign(new Error("OAuth token needs reauthorization"), { code: "reauth_required" }));

    await expect(syncAccount(db, Buffer.alloc(32, 7), "account-1", 20)).rejects.toThrow("OAuth token needs reauthorization");
    await expect(syncAccount(db, Buffer.alloc(32, 7), "account-1", 20)).rejects.toThrow("OAuth token needs reauthorization");

    expect(imapClientForAccount).toHaveBeenCalledTimes(2);
    const account = db.prepare("SELECT status, last_error, last_error_code FROM accounts WHERE id = ?").get("account-1") as {
      status: string;
      last_error: string | null;
      last_error_code: string | null;
    };
    expect(account.status).toBe("reauth_required");
    expect(account.last_error_code).toBe("reauth_required");
    expect(account.last_error).toBeTruthy();
    expect(account.last_error).not.toContain("OAuth token needs reauthorization");
  });

  it("stores a safe network explanation instead of the raw socket error", async () => {
    const secret = "do-not-persist-this-secret";
    imapClientForAccount.mockRejectedValue(Object.assign(new Error(`connect ENETUNREACH password=${secret}`), { code: "ENETUNREACH" }));

    await expect(syncAccount(db, Buffer.alloc(32, 7), "account-1", 20)).rejects.toThrow("ENETUNREACH");

    const account = db.prepare("SELECT status, last_error, last_error_code FROM accounts WHERE id = ?").get("account-1") as {
      status: string;
      last_error: string | null;
      last_error_code: string | null;
    };
    expect(account.status).toBe("error");
    expect(account.last_error_code).toBe("network_unavailable");
    expect(account.last_error).toBeTruthy();
    expect(account.last_error).not.toContain(secret);
    expect(account.last_error).not.toContain("ENETUNREACH");
  });

  it("keeps a partial folder failure visible until a later full sync succeeds", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const restricted = { path: "Restricted", name: "Restricted", listed: true, flags: new Set<string>() };
    const partialFailure = new Error("socket reset password=do-not-persist");
    const folderLock = { release: vi.fn() };
    Object.assign(client, {
      mailbox: { exists: 0 },
      list: vi.fn(async () => [inbox, restricted]),
      status: vi.fn(async () => ({ messages: 0, unseen: 0 })),
      getMailboxLock: vi.fn(async (path: string) => {
        if (path === restricted.path) throw partialFailure;
        return folderLock;
      }),
    });

    const partial = await syncAccount(db, Buffer.alloc(32, 7), "account-1", 20);

    expect(partial).toMatchObject({ folders: 2, failedFolders: 1 });
    let account = db.prepare("SELECT status, last_error, last_error_code, last_synced_at FROM accounts WHERE id = ?").get("account-1") as {
      status: string;
      last_error: string | null;
      last_error_code: string | null;
      last_synced_at: string | null;
    };
    expect(account).toMatchObject({ status: "degraded", last_error_code: "partial_sync" });
    expect(account.last_error).toContain("1 个文件夹");
    expect(account.last_error).not.toContain("password=");
    expect(account.last_synced_at).toBeTruthy();

    client.getMailboxLock.mockImplementation(async () => folderLock);
    const recovered = await syncAccount(db, Buffer.alloc(32, 7), "account-1", 20);

    expect(recovered).toMatchObject({ folders: 2, failedFolders: 0 });
    account = db.prepare("SELECT status, last_error, last_error_code FROM accounts WHERE id = ?").get("account-1") as {
      status: string;
      last_error: string | null;
      last_error_code: string | null;
      last_synced_at: string | null;
    };
    expect(account).toMatchObject({ status: "connected", last_error: null, last_error_code: null });
  });

  it("hydrates Cc and RFC threading headers from an IMAP source message", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const source = Buffer.from([
      "From: Alice <alice@example.com>",
      "To: Demo <demo@example.com>, Bob <bob@example.com>",
      "Cc: Carol <carol@example.com>",
      "Message-ID: <message@example.com>",
      "In-Reply-To: <parent@example.com>",
      "References: <root@example.com> <parent@example.com>",
      "Subject: Threaded message",
      "Date: Mon, 20 Jul 2026 03:04:05 +0000",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Threaded body",
    ].join("\r\n"));
    const fetch = vi.fn(async function* (_range: unknown, query: { source?: boolean }) {
      if (query.source) {
        yield {
          uid: 1,
          flags: new Set(["\\Seen"]),
          internalDate: new Date("2026-07-20T03:04:05.000Z"),
          size: source.length,
          source,
        };
        return;
      }
      yield { uid: 1, flags: new Set(["\\Seen"]) };
    });
    Object.assign(client, {
      mailbox: { exists: 1 },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch,
    });
    client.getMailboxLock.mockImplementation(async () => lock);

    const result = await syncAccount(db, Buffer.alloc(32, 7), "account-1", 20);

    expect(result).toMatchObject({ synced: 1, folders: 1, failedFolders: 0 });
    const row = db.prepare(`
      SELECT * FROM messages WHERE account_id = ? AND mailbox = ? AND uid = ?
    `).get("account-1", "INBOX", 1) as MessageStorageRow;
    const payload = messagePayloadForRow(row, masterKey);
    expect(row).toMatchObject({ message_id: null, in_reply_to: null, references_json: "[]", cc_json: "[]" });
    expect(payload.messageId).toBe("<message@example.com>");
    expect(payload.inReplyTo).toBe("<parent@example.com>");
    expect(payload.references).toEqual(["<root@example.com>", "<parent@example.com>"]);
    expect(payload.cc).toEqual([{ name: "Carol", address: "carol@example.com" }]);
  });

  it("counts only visible attachments, not multipart/related body images", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    // The reported bug: a newsletter whose only non-text part is its wordmark.
    // mailparser lists that part as an attachment (related: true), and the old
    // flag counted it, so the list showed a paperclip the reader could not
    // explain — the reader lists only non-related parts.
    const inlineSource = Buffer.from([
      "From: News <news@example.com>",
      "To: Demo <demo@example.com>",
      "Message-ID: <inline-only@example.com>",
      "Subject: Inline only",
      "Date: Mon, 20 Jul 2026 04:05:06 +0000",
      "MIME-Version: 1.0",
      'Content-Type: multipart/related; boundary="rel"',
      "",
      "--rel",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<p><img src="cid:logo@example.com"></p>',
      "--rel",
      'Content-Type: image/png; name="wordmark.png"',
      'Content-Disposition: inline; filename="wordmark.png"',
      "Content-Transfer-Encoding: base64",
      "Content-ID: <logo@example.com>",
      "",
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==",
      "--rel--",
      "",
    ].join("\r\n"));
    const attachedSource = Buffer.from([
      "From: Accounts <billing@example.com>",
      "To: Demo <demo@example.com>",
      "Message-ID: <invoice@example.com>",
      "Subject: Invoice",
      "Date: Mon, 20 Jul 2026 04:06:07 +0000",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="mix"',
      "",
      "--mix",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Attached.",
      "--mix",
      'Content-Type: application/pdf; name="invoice.pdf"',
      'Content-Disposition: attachment; filename="invoice.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0xLjQK",
      "--mix--",
      "",
    ].join("\r\n"));
    const fetch = vi.fn(async function* (_range: unknown, query: { source?: boolean }) {
      if (query.source) {
        yield { uid: 1, flags: new Set(["\\Seen"]), internalDate: new Date("2026-07-20T04:05:06.000Z"), size: inlineSource.length, source: inlineSource };
        yield { uid: 2, flags: new Set(["\\Seen"]), internalDate: new Date("2026-07-20T04:06:07.000Z"), size: attachedSource.length, source: attachedSource };
        return;
      }
      yield { uid: 1, flags: new Set(["\\Seen"]) };
      yield { uid: 2, flags: new Set(["\\Seen"]) };
    });
    Object.assign(client, {
      mailbox: { exists: 2 },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 2, unseen: 0 })),
      fetch,
    });

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ synced: 2, folders: 1 });

    const rows = db.prepare(`
      SELECT * FROM messages WHERE account_id = ? AND mailbox = ? AND uid IN (1, 2) ORDER BY uid
    `).all("account-1", "INBOX") as MessageStorageRow[];
    expect(rows.map((row) => [row.uid, row.has_attachments, row.attachment_kinds_json])).toEqual([
      [1, 0, "[]"],
      [2, 1, '["pdf"]'],
    ]);
    // The inline part is still stored: the reader's cid: rewrite needs it.
    const inlinePayload = messagePayloadForRow(rows[0]!, masterKey);
    expect(inlinePayload.attachments).toEqual([
      expect.objectContaining({ filename: "wordmark.png", related: true, contentType: "image/png" }),
    ]);
  });

  it("truncates an oversized body at sync time and keeps the message's metadata", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    // A hostile sender puts the payload in the body itself: an inline `data:`
    // image needs no attachment part, so attachment metadata never sees it.
    const hugeText = "t".repeat(MAX_STORED_TEXT_BODY_BYTES + 4096);
    const hugeHtml = `<p>${"h".repeat(MAX_STORED_HTML_BODY_BYTES + 4096)}<img src="data:image/png;base64,AAAA`;
    const source = Buffer.from([
      "From: Attacker <attacker@example.com>",
      "To: Demo <demo@example.com>",
      "Message-ID: <huge@example.com>",
      "Subject: Huge body",
      'Content-Type: multipart/alternative; boundary="alt"',
      "",
      "--alt",
      "Content-Type: text/plain; charset=utf-8",
      "",
      hugeText,
      "--alt",
      "Content-Type: text/html; charset=utf-8",
      "",
      hugeHtml,
      "--alt--",
      "",
    ].join("\r\n"));
    const fetch = vi.fn(async function* (_range: unknown, query: { source?: boolean }) {
      if (query.source) {
        yield { uid: 1, flags: new Set(["\\Seen"]), internalDate: new Date("2026-07-20T03:04:05.000Z"), size: source.length, source };
        return;
      }
      yield { uid: 1, flags: new Set(["\\Seen"]) };
    });
    Object.assign(client, {
      mailbox: { exists: 1 },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch,
    });
    client.getMailboxLock.mockImplementation(async () => lock);

    await syncAccount(db, masterKey, "account-1", 20);

    const row = db.prepare("SELECT * FROM messages WHERE account_id = ? AND mailbox = ? AND uid = ?")
      .get("account-1", "INBOX", 1) as MessageStorageRow;
    const payload = messagePayloadForRow(row, masterKey);
    expect(payload.textBody.endsWith(`\n\n${TRUNCATED_BODY_NOTICE}`)).toBe(true);
    expect(payload.textBody.startsWith("tttt")).toBe(true);
    expect(Buffer.byteLength(payload.textBody, "utf8"))
      .toBeLessThanOrEqual(MAX_STORED_TEXT_BODY_BYTES + 2 + Buffer.byteLength(TRUNCATED_BODY_NOTICE, "utf8"));
    expect(payload.htmlBody.endsWith(`<p>${TRUNCATED_BODY_NOTICE}</p>`)).toBe(true);
    expect(Buffer.byteLength(payload.htmlBody, "utf8"))
      .toBeLessThanOrEqual(MAX_STORED_HTML_BODY_BYTES + Buffer.byteLength(`<p>${TRUNCATED_BODY_NOTICE}</p>`, "utf8"));
    // Everything that identifies the mail survives the truncation.
    expect(payload.subject).toBe("Huge body");
    expect(payload.fromAddress).toBe("attacker@example.com");
    expect(payload.messageId).toBe("<huge@example.com>");
    expect(payload.snippet.length).toBeGreaterThan(0);
    expect(payload.snippet.length).toBeLessThanOrEqual(151);
    // The full RFC822 size stays on the row: it is what the UI shows and what
    // the export path reports, and the cap only bounds the stored body.
    expect(row.size).toBe(source.length);
    expect(row.has_attachments).toBe(0);
  });

  it("hydrates a legacy metadata-less row once and then stops re-fetching its source", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const source = Buffer.from([
      "From: Alice <alice@example.com>",
      "To: Demo <demo@example.com>",
      "Message-ID: <legacy@example.com>",
      "Subject: Legacy row",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Legacy body",
    ].join("\r\n"));
    const legacyPayload = {
      messageId: null,
      subject: "Legacy row",
      fromName: "",
      fromAddress: "alice@example.com",
      to: [],
      cc: null,
      inReplyTo: null,
      references: null,
      snippet: "",
      textBody: "",
      htmlBody: "",
      attachments: null,
    };
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, sent_at, flags_json, has_attachments, size,
        encrypted_payload, payload_version, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("legacy-1", "account-1", "INBOX", 99, new Date().toISOString(), "[]", 0, 0,
      encryptMessagePayload(masterKey, "legacy-1", "account-1", legacyPayload), 1, new Date().toISOString());
    const fetch = vi.fn(async function* (_range: unknown, query: { source?: boolean }) {
      if (query.source) {
        yield {
          uid: 99,
          flags: new Set<string>(),
          internalDate: new Date("2026-07-20T03:04:05.000Z"),
          size: source.length,
          source,
        };
        return;
      }
      yield { uid: 99, flags: new Set<string>() };
    });
    Object.assign(client, {
      mailbox: { exists: 100 },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 100, unseen: 0 })),
      fetch,
    });

    await syncAccount(db, masterKey, "account-1", 20);

    const hydrated = db.prepare(`
      SELECT payload_metadata_ready, encrypted_payload FROM messages WHERE id = ?
    `).get("legacy-1") as { payload_metadata_ready: number | null; encrypted_payload: string };
    expect(hydrated.payload_metadata_ready).toBe(1);
    const payload = messagePayloadForRow(
      db.prepare("SELECT * FROM messages WHERE id = ?").get("legacy-1") as MessageStorageRow,
      masterKey,
    );
    expect(payload.attachments).toEqual([]);
    expect(payload.cc).toEqual([]);
    expect(payload.references).toEqual([]);

    // A second sync answers the hydration question from the column alone and
    // must not fetch the source again. The row is cached, so nothing is new.
    // Call 1 is the UID probe, call 2 the metadata-only window.
    fetch.mockClear();
    const second = await syncAccount(db, masterKey, "account-1", 20);
    expect(second).toMatchObject({ synced: 0, folders: 1, failedFolders: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.every(([, query]) => !(query as { source?: unknown }).source)).toBe(true);
  });

  it("keeps a pending flags target when a metadata refresh rewrites the row with the provider's flags", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const source = Buffer.from([
      "From: Alice <alice@example.com>",
      "To: Demo <demo@example.com>",
      "Message-ID: <flagged@example.com>",
      "Subject: Flagged row",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Body",
    ].join("\r\n"));
    // A row whose flags a push has not settled yet, and whose payload metadata
    // is still missing: the one state in which sync both skips the flags (the
    // metadata UPDATE's guard) and rewrites the row (`upsert`'s conflict arm).
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, sent_at, flags_json,
        pending_flags_push, pending_flags_base_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("flagged-1", "account-1", "INBOX", 99, new Date().toISOString(),
      JSON.stringify(["\\Seen"]), 1, "[]", 0, 0, new Date().toISOString());
    const fetch = vi.fn(async function* (_range: unknown, query: { source?: boolean }) {
      if (query.source) {
        yield {
          uid: 99,
          flags: new Set<string>(),
          internalDate: new Date("2026-07-20T03:04:05.000Z"),
          size: source.length,
          source,
        };
        return;
      }
      yield { uid: 99, flags: new Set<string>() };
    });
    Object.assign(client, {
      mailbox: { exists: 100 },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 100, unseen: 0 })),
      fetch,
    });

    await syncAccount(db, masterKey, "account-1", 20);

    // The hydration half ran (the provider's payload replaced the local one),
    // but the flags half of the same upsert kept the unconfirmed target. Without
    // the guard `flags_json` would read `[]`, and `CONFIRMED_FLAGS_SQL` would
    // report the message as unread for the rest of the push's life.
    expect(db.prepare(`
      SELECT flags_json, pending_flags_push, pending_flags_base_json, payload_metadata_ready
      FROM messages WHERE id = ?
    `).get("flagged-1")).toEqual({
      flags_json: JSON.stringify(["\\Seen"]),
      pending_flags_push: 1,
      pending_flags_base_json: "[]",
      payload_metadata_ready: 1,
    });
  });

  it("skips the metadata refresh pass for rows written with complete metadata", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const completePayload = {
      messageId: "<complete@example.com>",
      subject: "Complete row",
      fromName: "Alice",
      fromAddress: "alice@example.com",
      to: [{ name: "", address: "demo@example.com" }],
      cc: [],
      inReplyTo: null,
      references: [],
      snippet: "Complete body",
      textBody: "Complete body",
      htmlBody: "",
      attachments: [],
    };
    const encrypted = encryptMessagePayload(masterKey, "complete-1", "account-1", completePayload);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, sent_at, flags_json, has_attachments, size,
        encrypted_payload, payload_version, payload_metadata_ready, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("complete-1", "account-1", "INBOX", 99, new Date().toISOString(), "[]", 0, 0, encrypted, 1, 1, new Date().toISOString());
    const fetch = vi.fn(async function* (_range: unknown, _query: { source?: boolean }) {
      yield { uid: 99, flags: new Set<string>() };
    });
    Object.assign(client, {
      mailbox: { exists: 100 },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 100, unseen: 0 })),
      fetch,
    });

    await syncAccount(db, masterKey, "account-1", 20);

    // UID probe + metadata-only window; the complete row must not trigger a
    // source fetch in either call.
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.every(([, query]) => !(query as { source?: unknown }).source)).toBe(true);
    const row = db.prepare("SELECT * FROM messages WHERE id = ?").get("complete-1") as MessageStorageRow;
    expect(row.encrypted_payload).toBe(encrypted);
    expect(row.payload_metadata_ready).toBe(1);
  });

  it("invalidates a folder cache and re-fetches when IMAP UIDVALIDITY changes", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const replacementSource = Buffer.from([
      "From: New Sender <new@example.com>",
      "To: Demo <demo@example.com>",
      "Message-ID: <replacement@example.com>",
      "Subject: Replacement message",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Replacement body",
    ].join("\r\n"));
    const fetch = vi.fn(async function* (_range: unknown, query: { source?: boolean }) {
      if (query.source) {
        yield {
          uid: 1,
          flags: new Set(["\\Seen"]),
          internalDate: new Date("2026-07-20T03:04:05.000Z"),
          size: replacementSource.length,
          source: replacementSource,
        };
        return;
      }
      yield { uid: 1, flags: new Set(["\\Seen"]) };
    });
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO folders (account_id, path, name, special_use, remote_total, remote_unseen, uid_validity) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, path) DO UPDATE SET
        name = excluded.name,
        special_use = excluded.special_use,
        remote_total = excluded.remote_total,
        remote_unseen = excluded.remote_unseen,
        uid_validity = excluded.uid_validity
    `)
      .run("account-1", "INBOX", "Inbox", "\\Inbox", 2, 0, "100");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("stale-reused-uid", "account-1", "INBOX", 1, "Old message", "Old", "old@example.com", "[]", now, "", "Old body", "", "[]", 0, 0, now);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_move_destination, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("pending-move", "account-1", "INBOX", -42, "Archive", "Pending move", "Demo", "demo@example.com", "[]", now, "", "", "", "[]", 0, 0, now);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_move_destination, pending_move_state, pending_move_special_use,
        subject, from_name, from_address, to_json, sent_at, snippet, text_body, html_body,
        flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "stale-intent", "account-1", "INBOX", 2, "Archive", "intent", "\\Archive",
      "Stale intent", "Demo", "demo@example.com", "[]", now, "", "", "", "[]", 0, 0, now,
    );
    Object.assign(client, {
      mailbox: { exists: 1, uidValidity: 200n },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch,
    });
    client.getMailboxLock.mockImplementation(async () => lock);

    await expect(syncAccount(db, Buffer.alloc(32, 7), "account-1", 20)).resolves.toMatchObject({ synced: 1, folders: 1 });

    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("message-1")).toBeUndefined();
    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("stale-reused-uid")).toBeUndefined();
    // The reset destroys the UID epoch the intent was verified against; the
    // intent row is dropped with the rest of the folder cache instead of being
    // stranded under a negative placeholder it can never recover from.
    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("stale-intent")).toBeUndefined();
    expect(db.prepare("SELECT mailbox, uid, pending_move_destination FROM messages WHERE id = ?").get("pending-move"))
      .toEqual({ mailbox: "INBOX", uid: -42, pending_move_destination: "Archive" });
    const replacementRow = db.prepare("SELECT * FROM messages WHERE account_id = ? AND mailbox = ? AND uid = ?")
      .get("account-1", "INBOX", 1) as MessageStorageRow;
    expect(replacementRow).toMatchObject({ subject: "", text_body: "", message_id: null });
    expect(messagePayloadForRow(replacementRow, masterKey)).toMatchObject({
      subject: "Replacement message",
      textBody: "Replacement body",
      messageId: "<replacement@example.com>",
    });
    expect(db.prepare("SELECT uid_validity FROM folders WHERE account_id = ? AND path = ?").get("account-1", "INBOX"))
      .toEqual({ uid_validity: "200" });
    // UID probe + window + source re-hydration of the reused UID.
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls.some(([, query]) => Boolean((query as { source?: unknown }).source))).toBe(true);
  });

  it("invalidates a legacy cache when a folder receives its first UIDVALIDITY", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const source = Buffer.from([
      "From: New Sender <new@example.com>",
      "To: Demo <demo@example.com>",
      "Message-ID: <first-epoch@example.com>",
      "Subject: First epoch",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "First epoch body",
    ].join("\r\n"));
    const fetch = vi.fn(async function* (_range: unknown, query: { source?: boolean }) {
      if (query.source) {
        yield { uid: 1, flags: new Set<string>(), internalDate: new Date("2026-07-20T03:04:05.000Z"), size: source.length, source };
        return;
      }
      yield { uid: 1, flags: new Set<string>() };
    });
    const now = new Date().toISOString();
    // The migration leaves `uid_validity` NULL: these rows were cached before
    // any epoch was recorded, so their UIDs prove nothing about the selected
    // mailbox.
    db.prepare("UPDATE folders SET uid_validity = NULL WHERE account_id = ? AND path = ?")
      .run("account-1", "INBOX");
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("legacy-cache", "account-1", "INBOX", 1, "Legacy message", "Old", "old@example.com", "[]", now, "", "Legacy body", "", "[]", 0, 0, now);
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_move_destination, pending_move_state, pending_move_special_use,
        subject, from_name, from_address, to_json, sent_at, snippet, text_body, html_body,
        flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "legacy-intent", "account-1", "INBOX", 2, "Archive", "intent", "\\Archive",
      "Legacy intent", "Demo", "demo@example.com", "[]", now, "", "", "", "[]", 0, 0, now,
    );
    Object.assign(client, {
      mailbox: { exists: 1, uidValidity: 200n },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch,
    });
    client.getMailboxLock.mockImplementation(async () => lock);

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ synced: 1, folders: 1 });

    // The first recorded epoch is a reset, not a write: the legacy row and the
    // intent it had no generation to verify against are invalidated before the
    // new generation is accepted.
    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("legacy-cache")).toBeUndefined();
    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("legacy-intent")).toBeUndefined();
    expect(db.prepare("SELECT uid_validity FROM folders WHERE account_id = ? AND path = ?").get("account-1", "INBOX"))
      .toEqual({ uid_validity: "200" });
  });

  it("keeps confirmed move rows and pending sends when a UIDVALIDITY reset clears the folder", async () => {
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const fetch = vi.fn(async function* () {
      yield { uid: 1, flags: new Set<string>() };
    });
    const now = new Date().toISOString();
    db.prepare("UPDATE folders SET uid_validity = ? WHERE account_id = ? AND path = ?")
      .run("100", "account-1", "INBOX");
    // The provider-owned row the reset is entitled to drop.
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("reset-cache", "account-1", "INBOX", 1, "Cached", "Old", "old@example.com", "[]", now, "", "", "", "[]", 0, 0, now);
    // A confirmed move no longer belongs to this UID epoch: it is keyed by its
    // durable destination + remote identity and must survive the reset.
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_move_destination, pending_move_state, pending_move_special_use,
        subject, from_name, from_address, to_json, sent_at, snippet, text_body, html_body,
        flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "confirmed-move", "account-1", "INBOX", -42, "Archive", "confirmed", "\\Archive",
      "Confirmed move", "Demo", "demo@example.com", "[]", now, "", "", "", "[]", 0, 0, now,
    );
    // A queued send is owned by the submission ledger, not by this folder's UID
    // epoch; deleting it would lose an accepted send.
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, pending_send, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "pending-send", "account-1", "INBOX", -77, "queued-send",
      "Queued send", "Demo", "demo@example.com", "[]", now, "", "", "", "[]", 0, 0, now,
    );
    Object.assign(client, {
      mailbox: { exists: 1, uidValidity: 200n },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => ({ messages: 1, unseen: 0 })),
      fetch,
    });
    client.getMailboxLock.mockImplementation(async () => lock);

    await expect(syncAccount(db, masterKey, "account-1", 20)).resolves.toMatchObject({ synced: 1, folders: 1 });

    // Dropping either protection (pending_move_destination or pending_send)
    // would delete a row whose outcome is owned outside this UID epoch.
    expect(db.prepare("SELECT id FROM messages WHERE id = ?").get("reset-cache")).toBeUndefined();
    expect(db.prepare("SELECT mailbox, uid, pending_move_destination, pending_move_state FROM messages WHERE id = ?").get("confirmed-move"))
      .toEqual({ mailbox: "INBOX", uid: -42, pending_move_destination: "Archive", pending_move_state: "confirmed" });
    expect(db.prepare("SELECT mailbox, uid, pending_send FROM messages WHERE id = ?").get("pending-send"))
      .toEqual({ mailbox: "INBOX", uid: -77, pending_send: "queued-send" });
    expect(db.prepare("SELECT uid_validity FROM folders WHERE account_id = ? AND path = ?").get("account-1", "INBOX"))
      .toEqual({ uid_validity: "200" });
  });

  it("keeps the local cache when LIST returns no folders", async () => {
    db.prepare(`
      INSERT INTO folders (account_id, path, name, special_use, remote_total, remote_unseen, uid_validity) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, path) DO UPDATE SET
        name = excluded.name,
        special_use = excluded.special_use,
        remote_total = excluded.remote_total,
        remote_unseen = excluded.remote_unseen,
        uid_validity = excluded.uid_validity
    `)
      .run("account-1", "INBOX", "Inbox", "\\Inbox", 2, 1, "100");
    Object.assign(client, {
      list: vi.fn(async () => []),
    });
    client.getMailboxLock.mockImplementation(async () => lock);

    // An empty LIST is a provider/connection artifact, never proof that all
    // folders vanished: the previous folder set and every cached message must
    // survive until the next pass recovers.
    await expect(syncAccount(db, Buffer.alloc(32, 7), "account-1", 20)).resolves.toMatchObject({ synced: 0, folders: 0 });

    expect(db.prepare("SELECT remote_total, remote_unseen, uid_validity FROM folders WHERE account_id = ? AND path = ?").get("account-1", "INBOX"))
      .toEqual({ remote_total: 2, remote_unseen: 1, uid_validity: "100" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE account_id = ?").get("account-1"))
      .not.toEqual({ count: 0 });
  });

  it("retains the last provider snapshot when STATUS is denied", async () => {
    db.prepare(`
      INSERT INTO folders (account_id, path, name, special_use, remote_total, remote_unseen, uid_validity) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, path) DO UPDATE SET
        name = excluded.name,
        special_use = excluded.special_use,
        remote_total = excluded.remote_total,
        remote_unseen = excluded.remote_unseen,
        uid_validity = excluded.uid_validity
    `)
      .run("account-1", "INBOX", "Inbox", "\\Inbox", 7, 3, "100");
    const inbox = { path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" };
    const fetch = vi.fn(async function* () {});
    Object.assign(client, {
      mailbox: { exists: 1, uidValidity: 100n },
      list: vi.fn(async () => [inbox]),
      status: vi.fn(async () => {
        throw new Error("STATUS not permitted for virtual folder");
      }),
      fetch,
    });
    client.getMailboxLock.mockImplementation(async () => lock);

    await expect(syncAccount(db, Buffer.alloc(32, 7), "account-1", 20)).resolves.toMatchObject({ synced: 0, folders: 1 });

    // A failed STATUS must not clobber the last provider observation into zero
    // -- "0 of them are unread" is a claim sync is not entitled to make when it
    // was just told it may not ask (contract D7). The badge counts are derived
    // from `messages` and are unaffected either way.
    expect(db.prepare("SELECT remote_total, remote_unseen, uid_validity FROM folders WHERE account_id = ? AND path = ?").get("account-1", "INBOX"))
      .toEqual({ remote_total: 7, remote_unseen: 3, uid_validity: "100" });
  });
});

describe("sync message limit warning", () => {
  let db: DatabaseHandle;
  const masterKey = Buffer.alloc(32, 7);
  const lock = { release: vi.fn() };
  // Five messages in the mailbox; the cap tests below decide how many syncs.
  const client = {
    usable: true,
    connect: vi.fn(async () => undefined),
    getMailboxLock: vi.fn(async () => lock),
    mailbox: { exists: 5, uidValidity: 1n },
    list: vi.fn(async () => [{ path: "INBOX", name: "Inbox", listed: true, flags: new Set<string>(), specialUse: "\\Inbox" }]),
    status: vi.fn(async () => ({ messages: 5, unseen: 0 })),
    fetch: vi.fn(async function* () {
      for (let uid = 1; uid <= 5; uid += 1) {
        yield { uid, emailId: `m${uid}`, flags: new Set(["\\Seen"]), internalDate: new Date(`2026-08-10T00:00:0${uid}.000Z`), size: 10, source: Buffer.from("Subject: x\r\n\r\nbody") };
      }
    }),
    logout: vi.fn(async () => undefined),
  };

  beforeEach(() => {
    db = openDatabase(":memory:");
    vi.clearAllMocks();
    client.getMailboxLock.mockImplementation(async () => lock);
    imapClientForAccount.mockReturnValue(client);
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("account-1", "demo@example.com", "custom", "Demo", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", now);
  });

  afterEach(() => {
    db.close();
  });

  it("keeps the account healthy and persists sync_limit when a folder exceeds the cap", async () => {
    const result = await syncAccount(db, masterKey, "account-1", 2);
    expect(result).toMatchObject({ folders: 1, failedFolders: 0, limitReached: true });
    expect(db.prepare("SELECT status, last_error, last_error_code, last_sync_warning_code FROM accounts WHERE id = ?").get("account-1"))
      .toEqual({ status: "connected", last_error: null, last_error_code: null, last_sync_warning_code: "sync_limit" });
  });

  it("clears a stale warning when the mailbox fits within the cap again", async () => {
    db.prepare("UPDATE accounts SET last_sync_warning_code = 'sync_limit' WHERE id = ?").run("account-1");
    const result = await syncAccount(db, masterKey, "account-1", 100);
    expect(result).toMatchObject({ folders: 1, failedFolders: 0, limitReached: false });
    expect(db.prepare("SELECT last_sync_warning_code FROM accounts WHERE id = ?").get("account-1"))
      .toEqual({ last_sync_warning_code: null });
  });

  it("never raises the warning when the cap is 0 (whole mailbox)", async () => {
    const result = await syncAccount(db, masterKey, "account-1", 0);
    expect(result).toMatchObject({ folders: 1, limitReached: false });
    expect(db.prepare("SELECT last_sync_warning_code FROM accounts WHERE id = ?").get("account-1"))
      .toEqual({ last_sync_warning_code: null });
  });
});

