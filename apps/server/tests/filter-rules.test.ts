import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as mailModule from "../src/mail.js";
import type * as syncFlagsModule from "../src/sync-flags.js";

const { imapClientForAccount, updateMessageFlags } = vi.hoisted(() => ({
  imapClientForAccount: vi.fn(),
  updateMessageFlags: vi.fn(),
}));

vi.mock("../src/mail.js", async (importOriginal) => {
  const actual = await importOriginal<typeof mailModule>();
  return { ...actual, imapClientForAccount };
});

vi.mock("../src/sync-flags.js", async (importOriginal) => {
  const actual = await importOriginal<typeof syncFlagsModule>();
  updateMessageFlags.mockImplementation(actual.updateMessageFlags);
  return { ...actual, updateMessageFlags };
});

import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { openDatabase, type DatabaseHandle } from "../src/db.js";
import {
  createFilterRule,
  deleteFilterRule,
  filterRuleCreateSchema,
  filterRuleUpdateSchema,
  listFilterRules,
  matchesFilterRuleConditions,
  updateFilterRule,
} from "../src/filter-rules.js";
import type { MessagePayload } from "../src/message-storage.js";
import { applyFilterRulesToNewMessages } from "../src/sync-filter-rules.js";
import { acquireAccountWriteSlots } from "../src/sync-locks.js";

function demoPayload(overrides: Partial<MessagePayload> = {}): MessagePayload {
  return {
    messageId: null,
    subject: "Weekly Digest",
    fromName: "Newsletter",
    fromAddress: "newsletter@example.com",
    to: [{ name: "Demo", address: "demo@example.com" }],
    cc: null,
    inReplyTo: null,
    references: null,
    snippet: "",
    textBody: "",
    htmlBody: "",
    attachments: null,
    ...overrides,
  };
}

describe("filter rules", () => {
  let db: DatabaseHandle;
  const masterKey = Buffer.alloc(32, 7);
  const lock = { release: vi.fn() };
  const client = {
    usable: true,
    // What the selected mailbox reports as its `UIDVALIDITY`. Left `undefined`
    // everywhere else, which the generation guard reads as "this transport does
    // not answer" rather than as a mismatch.
    mailbox: undefined as { uidValidity?: bigint } | undefined,
    connect: vi.fn(async () => undefined),
    getMailboxLock: vi.fn(async (_mailbox: string) => lock),
    messageFlagsAdd: vi.fn(async () => undefined),
    messageFlagsRemove: vi.fn(async () => undefined),
    messageMove: vi.fn(),
    logout: vi.fn(async () => undefined),
  };
  const now = new Date().toISOString();

  function insertMessage(
    id: string,
    options: {
      subject?: string;
      fromAddress?: string;
      fromName?: string;
      toJson?: string;
      hasAttachments?: number;
      flagsJson?: string;
      mailbox?: string;
      uid?: number;
    } = {},
  ): void {
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      "account-1",
      options.mailbox ?? "INBOX",
      options.uid ?? 42,
      options.subject ?? "Weekly Digest",
      options.fromName ?? "Newsletter",
      options.fromAddress ?? "newsletter@example.com",
      options.toJson ?? JSON.stringify([{ name: "Demo", address: "demo@example.com" }]),
      now,
      "",
      "",
      "",
      options.flagsJson ?? "[]",
      options.hasAttachments ?? 0,
      0,
      now,
    );
  }

  beforeEach(() => {
    db = openDatabase(":memory:");
    vi.clearAllMocks();
    client.mailbox = undefined;
    client.getMailboxLock.mockImplementation(async () => lock);
    client.messageMove.mockResolvedValue({ uidMap: new Map([[42, 100]]), uidValidity: 1n });
    imapClientForAccount.mockReturnValue(client);
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("account-1", "demo@example.com", "custom", "Demo", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", now);
    db.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)")
      .run("account-1", "INBOX", "Inbox", "\\Inbox");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "[Gmail]/All Mail", "All Mail", "\\All", "1");
  });

  afterEach(() => {
    db.close();
  });

  it("creates, lists, updates and deletes filter rules", () => {
    const created = createFilterRule(db, {
      name: "Newsletter archive",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "archive" }],
    });
    expect(created.enabled).toBe(true);
    expect(created.accountId).toBeNull();
    expect(listFilterRules(db)).toHaveLength(1);

    const updated = updateFilterRule(db, created.id, {
      enabled: false,
      conditions: [{ kind: "subject", value: "digest" }],
      actions: [{ kind: "mark_seen" }],
    });
    expect(updated?.enabled).toBe(false);
    expect(updated?.conditions).toEqual([{ kind: "subject", value: "digest" }]);

    const accountScoped = createFilterRule(db, {
      name: "Account only",
      accountId: "account-1",
      conditions: [{ kind: "has_attachments", value: true }],
      actions: [{ kind: "add_flag" }],
    });
    expect(listFilterRules(db, "account-1")).toHaveLength(2);
    expect(listFilterRules(db, "account-2")).toHaveLength(1);

    expect(deleteFilterRule(db, created.id)).toBe(true);
    expect(deleteFilterRule(db, created.id)).toBe(false);
    expect(listFilterRules(db)).toHaveLength(1);
    expect(listFilterRules(db).map((rule) => rule.id)).toContain(accountScoped.id);
  });

  it("rejects malformed rule conditions and actions through the strict schema", () => {
    expect(filterRuleCreateSchema.safeParse({
      name: "Bad condition",
      conditions: [{ kind: "from" }],
      actions: [{ kind: "archive" }],
    }).success).toBe(false);
    expect(filterRuleCreateSchema.safeParse({
      name: "Bad action",
      conditions: [{ kind: "from", value: "x" }],
      actions: [{ kind: "archive", folderPath: "Inbox" }],
    }).success).toBe(false);
    expect(filterRuleCreateSchema.safeParse({
      name: "",
      conditions: [{ kind: "from", value: "x" }],
      actions: [{ kind: "archive" }],
    }).success).toBe(false);
    expect(filterRuleCreateSchema.safeParse({
      name: "No actions",
      conditions: [{ kind: "from", value: "x" }],
      actions: [],
    }).success).toBe(false);
    expect(filterRuleUpdateSchema.safeParse({ name: "Renamed" }).success).toBe(true);
    expect(filterRuleUpdateSchema.safeParse({}).success).toBe(false);
  });

  it("matches every condition kind against a message payload", () => {
    const payload = demoPayload({ attachments: [{ partId: "1", filename: "a.pdf", contentType: "application/pdf", size: 1, related: false, disposition: "attachment" }] });
    expect(matchesFilterRuleConditions([{ kind: "from", value: "NEWSLETTER" }], payload)).toBe(true);
    expect(matchesFilterRuleConditions([{ kind: "from", value: "no-match" }], payload)).toBe(false);
    expect(matchesFilterRuleConditions([{ kind: "to", value: "DEMO@example" }], payload)).toBe(true);
    expect(matchesFilterRuleConditions([{ kind: "subject", value: "Weekly" }], payload)).toBe(true);
    expect(matchesFilterRuleConditions([{ kind: "subject", value: "weekly" }], payload)).toBe(true);
    expect(matchesFilterRuleConditions([{ kind: "has_attachments", value: true }], payload)).toBe(true);
    expect(matchesFilterRuleConditions([{ kind: "has_attachments", value: false }], payload)).toBe(false);
    // A body image is not an attachment: the rule must agree with the reader,
    // which renders no attachment section for this message.
    const inlineOnly = demoPayload({
      attachments: [{ partId: "2.2", filename: "wordmark.png", contentType: "image/png", size: 9, related: true, disposition: "inline" }],
    });
    expect(matchesFilterRuleConditions([{ kind: "has_attachments", value: false }], inlineOnly)).toBe(true);
    expect(matchesFilterRuleConditions([{ kind: "has_attachments", value: true }], inlineOnly)).toBe(false);
    // All conditions are ANDed.
    expect(matchesFilterRuleConditions([
      { kind: "from", value: "other-sender" },
      { kind: "has_attachments", value: false },
    ], demoPayload())).toBe(false);
    expect(matchesFilterRuleConditions([
      { kind: "from", value: "newsletter" },
      { kind: "has_attachments", value: false },
    ], demoPayload())).toBe(true);
  });

  it("applies the first matching rule's actions to a new inbox message", async () => {
    insertMessage("message-1");
    createFilterRule(db, {
      name: "Flag digest",
      conditions: [{ kind: "subject", value: "digest" }],
      actions: [{ kind: "add_flag" }],
    });
    createFilterRule(db, {
      name: "Read newsletter",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "mark_seen" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 1, failed: 0 });
    // Only the first matching rule (by position) runs.
    expect(client.messageFlagsAdd).toHaveBeenCalledWith(42, ["\\Flagged"], { uid: true });
    expect(client.messageFlagsRemove).not.toHaveBeenCalled();
    const row = db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("message-1") as { flags_json: string };
    expect(JSON.parse(row.flags_json)).toContain("\\Flagged");
  });

  it("does nothing when no rule matches or the message is missing", async () => {
    insertMessage("message-1", { fromAddress: "noreply@example.com", fromName: "NoReply" });
    createFilterRule(db, {
      name: "Newsletter only",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "mark_seen" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }, { id: "missing" }], undefined, undefined);

    expect(result).toEqual({ matched: 0, failed: 0 });
    expect(client.connect).not.toHaveBeenCalled();
  });

  it("honors the rule account scope and enabled flag", async () => {
    db.prepare(`
      INSERT INTO accounts (
        id, email, provider, provider_name, encrypted_password,
        imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
        username_mode, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run("account-2", "other@example.com", "custom", "Demo", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", now);
    insertMessage("message-1");
    createFilterRule(db, {
      name: "Disabled",
      enabled: false,
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "mark_seen" }],
    });
    createFilterRule(db, {
      name: "Other account",
      accountId: "account-2",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "add_flag" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 0, failed: 0 });
    expect(client.connect).not.toHaveBeenCalled();
  });

  it("moves a matched message to a specific folder", async () => {
    insertMessage("message-1");
    createFilterRule(db, {
      name: "Move to project",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "move_to_folder", folderPath: "[Gmail]/All Mail" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 1, failed: 0 });
    expect(client.messageMove).toHaveBeenCalledWith(42, "[Gmail]/All Mail", { uid: true });
    const row = db.prepare("SELECT mailbox, uid FROM messages WHERE id = ?").get("message-1") as { mailbox: string; uid: number };
    expect(row.mailbox).toBe("[Gmail]/All Mail");
    expect(row.uid).toBe(100);
  });

  it("continues a rule on the position its move to a folder confirmed", async () => {
    insertMessage("message-1");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    client.getMailboxLock.mockImplementation(async (mailbox: string) => {
      client.mailbox = { uidValidity: mailbox === "Archive" ? 20n : 10n };
      return lock;
    });
    client.messageMove.mockResolvedValue({ uidMap: new Map([[42, 100]]), uidValidity: 20n });
    createFilterRule(db, {
      name: "File and read",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "move_to_folder", folderPath: "Archive" }, { kind: "mark_seen" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 1, failed: 0 });
    // The mark-seen must address the UID the confirmed move produced, in the
    // destination folder, not the pre-move INBOX UID.
    expect(client.messageFlagsAdd).toHaveBeenCalledWith(100, ["\\Seen"], { uid: true });
    const row = db.prepare("SELECT mailbox, uid, flags_json FROM messages WHERE id = ?").get("message-1") as {
      mailbox: string; uid: number; flags_json: string;
    };
    expect(row).toMatchObject({ mailbox: "Archive", uid: 100 });
    expect(JSON.parse(row.flags_json)).toContain("\\Seen");
  });

  it("continues a rule on the position its archive action confirmed", async () => {
    insertMessage("message-1");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    client.getMailboxLock.mockImplementation(async (mailbox: string) => {
      client.mailbox = { uidValidity: mailbox === "Archive" ? 20n : 10n };
      return lock;
    });
    client.messageMove.mockResolvedValue({ uidMap: new Map([[42, 100]]), uidValidity: 20n });
    createFilterRule(db, {
      name: "Archive and read",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "archive" }, { kind: "mark_seen" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 1, failed: 0 });
    expect(client.messageFlagsAdd).toHaveBeenCalledWith(100, ["\\Seen"], { uid: true });
  });

  it("keeps a move successful without UIDPLUS and stops later actions", async () => {
    insertMessage("message-1");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    // No UIDPLUS mapping: the provider moved the message but the cache holds only
    // an unverified placeholder. A later action must not guess a new UID.
    client.messageMove.mockResolvedValue({ uidMap: undefined });
    createFilterRule(db, {
      name: "File and read",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "move_to_folder", folderPath: "Archive" }, { kind: "mark_seen" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    // The provider reported the move as done, so the rule is a success that
    // stops at the pending position rather than a failure that invites a retry.
    expect(result).toEqual({ matched: 1, failed: 0 });
    // The entrypoint itself must not run: a pending-move block inside it would
    // also leave no STORE behind, hiding a later action that was attempted.
    expect(updateMessageFlags).not.toHaveBeenCalled();
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    const row = db.prepare("SELECT mailbox, uid, pending_move_state FROM messages WHERE id = ?").get("message-1") as {
      mailbox: string; uid: number; pending_move_state: string;
    };
    expect(row).toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed" });
    expect(row.uid).toBeLessThan(0);
  });

  it("keeps a move-only rule successful when the position awaits verification", async () => {
    insertMessage("message-1");
    createFilterRule(db, {
      name: "File newsletter",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "move_to_folder", folderPath: "[Gmail]/All Mail" }],
    });
    // A confirmed remote move without UIDVALIDITY: the UID alone cannot be
    // attributed to an epoch, so the row keeps the pending destination.
    client.messageMove.mockResolvedValue({ uidMap: new Map([[42, 100]]) });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 1, failed: 0 });
    const row = db.prepare("SELECT uid, pending_move_state, pending_move_destination FROM messages WHERE id = ?").get("message-1") as {
      uid: number; pending_move_state: string; pending_move_destination: string;
    };
    expect(row).toMatchObject({ pending_move_state: "confirmed", pending_move_destination: "[Gmail]/All Mail" });
    expect(row.uid).toBeLessThan(0);
  });

  it("stops continuation when the move's COPYUID response carries no UIDVALIDITY", async () => {
    insertMessage("message-1");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    client.messageMove.mockResolvedValue({ uidMap: new Map([[42, 100]]) });
    createFilterRule(db, {
      name: "File and read",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "move_to_folder", folderPath: "Archive" }, { kind: "mark_seen" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    // The move itself may have landed, but without the generation the UID
    // cannot be attributed to an epoch: the rule stops at the pending state
    // instead of failing, and the later action must not run.
    expect(result).toEqual({ matched: 1, failed: 0 });
    expect(updateMessageFlags).not.toHaveBeenCalled();
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it("does not continue onto the new generation when a rebuild races the reported one", async () => {
    insertMessage("message-1");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    client.messageMove.mockImplementationOnce(async () => {
      // The provider answered with generation 20, but a rebuild lands while its
      // response travels back: the destination is now generation 21 and UID 100
      // belongs to whatever the server put there in the new epoch.
      db.prepare("UPDATE folders SET uid_validity = '21' WHERE account_id = 'account-1' AND path = 'Archive'").run();
      client.mailbox = { uidValidity: 21n };
      return { uidMap: new Map([[42, 100]]), uidValidity: 20n };
    });
    createFilterRule(db, {
      name: "File and read",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "move_to_folder", folderPath: "Archive" }, { kind: "mark_seen" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 1, failed: 0 });
    expect(updateMessageFlags).not.toHaveBeenCalled();
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    // Landing must take the reconciliation path rather than bind the row to the
    // UID that the reported generation no longer describes.
    const row = db.prepare("SELECT mailbox, uid, pending_move_state FROM messages WHERE id = ?").get("message-1") as {
      mailbox: string; uid: number; pending_move_state: string;
    };
    expect(row).toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed" });
    expect(row.uid).not.toBe(100);
  });

  it("keeps the destination's same-UID message when the response omits UIDVALIDITY", async () => {
    insertMessage("message-1");
    insertMessage("message-2", { mailbox: "Archive", uid: 100 });
    db.prepare("UPDATE messages SET remote_id_lookup = NULL WHERE id = 'message-1'").run();
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    db.prepare("UPDATE messages SET remote_id_lookup = 'other' WHERE id = 'message-2'").run();
    client.getMailboxLock.mockImplementation(async (mailbox: string) => {
      client.mailbox = { uidValidity: mailbox === "Archive" ? 20n : 10n };
      return lock;
    });
    client.messageMove.mockResolvedValue({ uidMap: new Map([[42, 100]]) });
    createFilterRule(db, {
      name: "File and read",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "move_to_folder", folderPath: "Archive" }, { kind: "mark_seen" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 1, failed: 0 });
    expect(updateMessageFlags).not.toHaveBeenCalled();
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    // The occupant of the reported UID in the new epoch is a different message
    // and must survive; the source row is only marked as awaiting verification.
    expect(db.prepare("SELECT id FROM messages WHERE mailbox = 'Archive' AND uid = 100").get()).toEqual({ id: "message-2" });
    const source = db.prepare("SELECT mailbox, uid, pending_move_state, pending_move_destination FROM messages WHERE id = ?").get("message-1") as {
      mailbox: string; uid: number; pending_move_state: string; pending_move_destination: string;
    };
    expect(source).toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed", pending_move_destination: "Archive" });
    expect(source.uid).toBeLessThan(0);
  });

  it("keeps the destination's same-UID message when the reported generation conflicts", async () => {
    insertMessage("message-1");
    insertMessage("message-2", { mailbox: "Archive", uid: 100 });
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    db.prepare("UPDATE messages SET remote_id_lookup = 'other' WHERE id = 'message-2'").run();
    client.getMailboxLock.mockImplementation(async (mailbox: string) => {
      client.mailbox = { uidValidity: mailbox === "Archive" ? 20n : 10n };
      return lock;
    });
    // The response names an epoch the cache disagrees with: binding by 100 would
    // claim the occupant's UID from a different generation.
    client.messageMove.mockResolvedValue({ uidMap: new Map([[42, 100]]), uidValidity: 19n });
    createFilterRule(db, {
      name: "File and read",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "move_to_folder", folderPath: "Archive" }, { kind: "mark_seen" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 1, failed: 0 });
    expect(updateMessageFlags).not.toHaveBeenCalled();
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    expect(db.prepare("SELECT id FROM messages WHERE mailbox = 'Archive' AND uid = 100").get()).toEqual({ id: "message-2" });
    const source = db.prepare("SELECT mailbox, uid, pending_move_state FROM messages WHERE id = ?").get("message-1") as {
      mailbox: string; uid: number; pending_move_state: string;
    };
    expect(source).toMatchObject({ mailbox: "INBOX", pending_move_state: "confirmed" });
    expect(source.uid).not.toBe(100);
  });

  it("refuses a move when the match observed no generation, even if cache and provider later agree", async () => {
    insertMessage("message-1");
    db.prepare("INSERT INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, ?, ?, ?, ?)")
      .run("account-1", "Archive", "Archive", "\\Archive", "20");
    client.connect.mockImplementationOnce(async () => {
      // While the rule waits, a sync records what the provider reports. The
      // cache and the provider now agree, but neither can prove the row is the
      // message the rule matched, because acceptance observed no generation.
      db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
      client.mailbox = { uidValidity: 10n };
    });
    createFilterRule(db, {
      name: "File newsletter",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "move_to_folder", folderPath: "Archive" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 0, failed: 1 });
    expect(client.messageMove).not.toHaveBeenCalled();
  });

  it("refuses a rule write when the cached UID belongs to a rebuilt mailbox", async () => {
    insertMessage("message-1");
    db.prepare("UPDATE folders SET uid_validity = '123' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    // The provider rebuilt the folder: the same number now belongs to a different
    // message, so flagging the cached UID would mark the wrong mail.
    client.mailbox = { uidValidity: 456n };
    createFilterRule(db, {
      name: "Flag digest",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "add_flag" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 0, failed: 1 });
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    const row = db.prepare("SELECT flags_json, pending_flags_push FROM messages WHERE id = ?").get("message-1") as
      { flags_json: string; pending_flags_push: number | null };
    expect(JSON.parse(row.flags_json)).not.toContain("\\Flagged");
    expect(row.pending_flags_push).toBeNull();
  });

  it("refuses a rule write when a sync advances the cache during connect", async () => {
    insertMessage("message-1");
    db.prepare("UPDATE folders SET uid_validity = '123' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    // The patch snapshot was taken at generation 123. A sync then finishes while
    // the command is connecting: it rewrites the cache to 456 and the provider
    // reports 456 too. Judging by a fresh cache read would see 456 == 456 and
    // STORE the UID the snapshot took under the old generation.
    client.connect.mockImplementationOnce(async () => {
      db.prepare("UPDATE folders SET uid_validity = '456' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
      client.mailbox = { uidValidity: 456n };
      return undefined;
    });
    createFilterRule(db, {
      name: "Flag digest",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "add_flag" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 0, failed: 1 });
    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it("does not flag a rebuilt mailbox's new message that reused the matched id and UID", async () => {
    insertMessage("message-1");
    db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    createFilterRule(db, {
      name: "Flag digest",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "add_flag" }],
    });
    // Hold the account write slot so the rule matches the old message and then
    // waits. While it waits, a sync finishes a rebuilt mailbox: the cached id is
    // reused for the same (mailbox, uid) pair, now carrying a different message
    // and a new generation. The old build takes its snapshot only after this
    // point, so both sides read the new generation and the STORE goes out.
    const releases = await acquireAccountWriteSlots(["account-1"]);
    const applying = applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      db.prepare("UPDATE messages SET subject = 'Different message', flags_json = '[]' WHERE id = 'message-1'").run();
      db.prepare("UPDATE folders SET uid_validity = '11' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
      client.mailbox = { uidValidity: 11n };
    } finally {
      releases[0]!();
    }

    const result = await applying;

    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    expect(result).toEqual({ matched: 0, failed: 1 });
    const row = db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("message-1") as { flags_json: string };
    expect(JSON.parse(row.flags_json)).not.toContain("\\Flagged");
  });

  it("refuses the matched-id replacement even when the transport reports no generation", async () => {
    insertMessage("message-1");
    db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    createFilterRule(db, {
      name: "Flag digest",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "add_flag" }],
    });
    const releases = await acquireAccountWriteSlots(["account-1"]);
    const applying = applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      db.prepare("UPDATE messages SET subject = 'Different message', flags_json = '[]' WHERE id = 'message-1'").run();
      db.prepare("UPDATE folders SET uid_validity = '11' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
      // No live generation: the old build can only compare the snapshot it took
      // after the replacement, which agrees with the cache. The accepted
      // position/generation is the only evidence left.
    } finally {
      releases[0]!();
    }

    const result = await applying;

    expect(client.messageFlagsAdd).not.toHaveBeenCalled();
    expect(result).toEqual({ matched: 0, failed: 1 });
    const row = db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("message-1") as { flags_json: string };
    expect(JSON.parse(row.flags_json)).not.toContain("\\Flagged");
  });

  it("does not write the flag back onto a message that replaced the row during the STORE", async () => {
    insertMessage("message-1");
    db.prepare("UPDATE folders SET uid_validity = '10' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
    client.mailbox = { uidValidity: 10n };
    let replaced = false;
    client.messageFlagsAdd.mockImplementationOnce(async () => {
      // The provider accepted the STORE for the old message. While the response
      // travels back, sync replaces the cached row: same id and UID, new
      // generation, no flags. Writing the confirmed flags back by id alone would
      // star the new message the user never matched.
      db.prepare("UPDATE messages SET subject = 'Different message', flags_json = '[]' WHERE id = 'message-1'").run();
      db.prepare("UPDATE folders SET uid_validity = '11' WHERE account_id = 'account-1' AND path = 'INBOX'").run();
      replaced = true;
      return undefined;
    });
    createFilterRule(db, {
      name: "Flag digest",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "add_flag" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(replaced).toBe(true);
    // The remote write targeted the message the rule matched, at its old UID.
    expect(client.messageFlagsAdd).toHaveBeenCalledWith(42, ["\\Flagged"], { uid: true });
    expect(result).toEqual({ matched: 1, failed: 0 });
    const row = db.prepare("SELECT flags_json FROM messages WHERE id = ?").get("message-1") as { flags_json: string };
    expect(JSON.parse(row.flags_json)).not.toContain("\\Flagged");
  });

  it("reports a failed action without rejecting the batch", async () => {
    insertMessage("message-1");
    client.messageFlagsAdd.mockRejectedValueOnce(new Error("IMAP rejected flag update"));
    createFilterRule(db, {
      name: "Flag all",
      conditions: [{ kind: "from", value: "newsletter" }],
      actions: [{ kind: "add_flag" }],
    });

    const result = await applyFilterRulesToNewMessages(db, masterKey, "account-1", [{ id: "message-1" }], undefined, undefined);

    expect(result).toEqual({ matched: 0, failed: 1 });
  });
});

const insertAccountStatement = `
  INSERT INTO accounts (
    id, email, provider, provider_name, encrypted_password,
    imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
    username_mode, status, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

describe("filter rules API routes", () => {
  let app: FastifyInstance;
  let routeDb: DatabaseHandle;
  const routeNow = new Date().toISOString();

  beforeEach(async () => {
    routeDb = openDatabase(":memory:");
    app = await buildApp({ db: routeDb, masterKey: Buffer.alloc(32, 7) });
    routeDb.prepare(insertAccountStatement)
      .run("account-1", "demo@example.com", "custom", "Demo", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", routeNow);
    routeDb.prepare("INSERT INTO folders (account_id, path, name, special_use) VALUES (?, ?, ?, ?)")
      .run("account-1", "INBOX", "Inbox", "\\Inbox");
  });

  afterEach(async () => {
    await app.close();
    routeDb.close();
  });

  it("lists, creates, updates and deletes rules over HTTP", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/filter-rules",
      payload: {
        name: "Newsletter archive",
        conditions: [{ kind: "from", value: "newsletter" }],
        actions: [{ kind: "archive" }],
      },
    });
    expect(create.statusCode).toBe(200);
    const created = create.json() as { rule: { id: string; name: string; accountId: string | null } };
    expect(created.rule.name).toBe("Newsletter archive");
    expect(created.rule.accountId).toBeNull();

    const list = await app.inject({ method: "GET", url: "/api/filter-rules" });
    expect(list.statusCode).toBe(200);
    expect(list.json().rules).toHaveLength(1);

    const patch = await app.inject({
      method: "PATCH",
      url: `/api/filter-rules/${created.rule.id}`,
      payload: { enabled: false, actions: [{ kind: "mark_seen" }] },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().rule.enabled).toBe(false);
    expect(patch.json().rule.actions).toEqual([{ kind: "mark_seen" }]);

    const remove = await app.inject({ method: "DELETE", url: `/api/filter-rules/${created.rule.id}` });
    expect(remove.statusCode).toBe(200);
    expect(remove.json().ok).toBe(true);

    const afterRemove = await app.inject({ method: "GET", url: "/api/filter-rules" });
    expect(afterRemove.json().rules).toHaveLength(0);
  });

  it("rejects malformed payloads and missing accounts over HTTP", async () => {
    const malformed = await app.inject({
      method: "POST",
      url: "/api/filter-rules",
      payload: { name: "", conditions: [], actions: [] },
    });
    expect(malformed.statusCode).toBe(400);

    const unknownAccount = await app.inject({
      method: "POST",
      url: "/api/filter-rules",
      payload: {
        name: "Scoped",
        accountId: "account-missing",
        conditions: [{ kind: "from", value: "x" }],
        actions: [{ kind: "archive" }],
      },
    });
    expect(unknownAccount.statusCode).toBe(404);

    const missing = await app.inject({ method: "PATCH", url: "/api/filter-rules/missing-id", payload: { name: "Renamed" } });
    expect(missing.statusCode).toBe(404);

    const remove = await app.inject({ method: "DELETE", url: "/api/filter-rules/missing-id" });
    expect(remove.statusCode).toBe(404);
  });

  it("scopes listings by account while always including global rules", async () => {
    routeDb.prepare(insertAccountStatement)
      .run("account-2", "other@example.com", "custom", "Demo", "encrypted", "imap.example.com", 993, 1, "smtp.example.com", 465, 1, "email", "connected", routeNow);
    for (const rule of [
      { name: "Global", conditions: [{ kind: "subject", value: "global" }], actions: [{ kind: "mark_seen" }] },
      { name: "Account one", accountId: "account-1", conditions: [{ kind: "subject", value: "one" }], actions: [{ kind: "add_flag" }] },
      { name: "Account two", accountId: "account-2", conditions: [{ kind: "subject", value: "two" }], actions: [{ kind: "archive" }] },
    ]) {
      const response = await app.inject({ method: "POST", url: "/api/filter-rules", payload: rule });
      expect(response.statusCode).toBe(200);
    }

    const all = await app.inject({ method: "GET", url: "/api/filter-rules" });
    expect(all.json().rules).toHaveLength(3);

    const scoped = await app.inject({ method: "GET", url: "/api/filter-rules?accountId=account-1" });
    expect(scoped.statusCode).toBe(200);
    expect(scoped.json().rules.map((rule: { name: string }) => rule.name).sort()).toEqual(["Account one", "Global"]);
  });
});

