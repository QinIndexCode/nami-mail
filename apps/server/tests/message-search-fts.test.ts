import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { openDatabase, type DatabaseHandle } from "../src/db.js";
import { deleteMessageFts, ftsIndexedMessageCount, indexMessageFts, messageFtsDrift, rebuildMessageFtsIndex, type FtsPayload } from "../src/message-search.js";
import { messagePayloadForRow, protectedMessageColumns, type MessageStorageRow } from "../src/message-storage.js";

const MASTER_KEY = Buffer.alloc(32, 19);
// The rebuild route only exists when a token is configured (see app.ts), so
// every test that calls it authenticates like the desktop host does.
const MAINTENANCE_TOKEN = "maintenance-test-token";

function insertAccount(db: DatabaseHandle, id = "account-1"): void {
  db.prepare(`
    INSERT INTO accounts (
      id, email, provider, provider_name, encrypted_password,
      imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
      username_mode, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, `${id}@example.com`, "custom", "Demo", "encrypted",
    "imap.example.com", 993, 1, "smtp.example.com", 465, 1,
    "email", "connected", new Date().toISOString(),
  );
}

/** Inserts a production-shaped row: encrypted payload plus an FTS index row. */
function insertIndexedMessage(
  db: DatabaseHandle,
  id: string,
  accountId: string,
  mailbox: string,
  uid: number,
  payload: FtsPayload,
): void {
  const now = new Date().toISOString();
  const protectedColumns = protectedMessageColumns(MASTER_KEY, id, accountId, {
    messageId: `<${id}@example.com>`,
    subject: payload.subject,
    fromName: payload.fromName,
    fromAddress: payload.fromAddress,
    to: payload.to ?? [],
    cc: payload.cc ?? [],
    inReplyTo: null,
    references: [],
    snippet: payload.textBody.slice(0, 220),
    textBody: payload.textBody,
    htmlBody: "",
    attachments: payload.attachments ?? null,
  });
  db.prepare(`
    INSERT INTO messages (
      id, account_id, mailbox, uid, sent_at, flags_json, has_attachments,
      size, created_at, encrypted_payload, payload_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
  `).run(id, accountId, mailbox, uid, now, "[]", payload.attachments?.length ? 1 : 0, now, protectedColumns.encryptedPayload, protectedColumns.payloadVersion);
  indexMessageFts(db, id, payload);
}

describe("message FTS search", () => {
  let db: DatabaseHandle;
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
    db?.close();
  });

  it("matches substrings and tokens across subject, sender, and body", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY });
    insertIndexedMessage(db, "m1", "account-1", "INBOX", 1, {
      subject: "Quarterly report",
      fromName: "Alice Chen",
      fromAddress: "alice@example.com",
      textBody: "Attached the Q3 numbers.",
    });
    insertIndexedMessage(db, "m2", "account-1", "INBOX", 2, {
      subject: "Lunch plan",
      fromName: "Bob",
      fromAddress: "bob@example.com",
      textBody: "How about Wednesday noon?",
    });

    // Substring inside a word.
    const subjectHit = await app.inject({ method: "GET", url: "/api/messages?q=uarter" });
    expect(subjectHit.statusCode).toBe(200);
    expect(subjectHit.json().total).toBe(1);
    expect(subjectHit.json().items[0].id).toBe("m1");

    // Sender address match.
    const senderHit = await app.inject({ method: "GET", url: "/api/messages?q=alice%40example" });
    expect(senderHit.statusCode).toBe(200);
    expect(senderHit.json().total).toBe(1);

    // Body token match (case-insensitive substring).
    const bodyHit = await app.inject({ method: "GET", url: "/api/messages?q=WEDNESDAY" });
    expect(bodyHit.statusCode).toBe(200);
    expect(bodyHit.json().total).toBe(1);
    expect(bodyHit.json().items[0].id).toBe("m2");

    // No match.
    const miss = await app.inject({ method: "GET", url: "/api/messages?q=zebra" });
    expect(miss.statusCode).toBe(200);
    expect(miss.json().total).toBe(0);
  });

  it("searches recipient, cc, and attachment names already present in the FTS index", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY });
    insertIndexedMessage(db, "indexed-fields", "account-1", "INBOX", 1, {
      subject: "Routine update",
      fromName: "Sender",
      fromAddress: "sender@example.com",
      textBody: "Nothing special.",
      to: [{ name: "林青", address: "recipient@example.test" }],
      cc: [{ name: "Carbon", address: "carbon@example.test" }],
      attachments: [{ filename: "quarterly_report-20%.pdf", partId: "2", contentType: "application/pdf", size: 42, disposition: "attachment", related: false }],
    });
    // Both wildcard characters must be literal. An unescaped LIKE would also
    // select this row, including when resolving the user's bulk selection.
    insertIndexedMessage(db, "wildcard-decoy", "account-1", "INBOX", 2, {
      subject: "Unrelated", fromName: "Sender", fromAddress: "sender@example.com", textBody: "",
      attachments: [{ filename: "quarterlyXreport-200.pdf", partId: "2", contentType: "application/pdf", size: 42, disposition: "attachment", related: false }],
    });

    for (const query of ["林青", "RECIPIENT@example", "carbon@example", "quarterly_report-20%.pdf"]) {
      const response = await app.inject({ method: "GET", url: `/api/messages?q=${encodeURIComponent(query)}` });
      expect(response.statusCode, query).toBe(200);
      expect(response.json().total, query).toBe(1);
      expect(response.json().items.map((item: { id: string }) => item.id), query).toEqual(["indexed-fields"]);
    }
  });

  it("matches two-character CJK queries", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY });
    insertIndexedMessage(db, "zh1", "account-1", "INBOX", 1, {
      subject: "中文邮件标题",
      fromName: "测试",
      fromAddress: "sender@example.com",
      textBody: "这是一封中文正文邮件",
    });
    insertIndexedMessage(db, "zh2", "account-1", "INBOX", 2, {
      subject: "English subject",
      fromName: "测试",
      fromAddress: "sender@example.com",
      textBody: "No Chinese body here",
    });

    const hit = await app.inject({ method: "GET", url: "/api/messages?q=%E4%B8%AD%E6%96%87" });
    expect(hit.statusCode).toBe(200);
    expect(hit.json().total).toBe(1);
    expect(hit.json().items[0].id).toBe("zh1");

    const senderHit = await app.inject({ method: "GET", url: "/api/messages?q=%E6%B5%8B%E8%AF%95" });
    expect(senderHit.statusCode).toBe(200);
    expect(senderHit.json().total).toBe(2);
  });

  it("treats LIKE wildcards literally instead of as patterns", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY });
    insertIndexedMessage(db, "pct", "account-1", "INBOX", 1, {
      subject: "Project 100% done",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    insertIndexedMessage(db, "under", "account-1", "INBOX", 2, {
      subject: "code_branch merge",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    // Decoys: the wildcard characters must be matched literally, so neither of
    // these may answer a query that literally contains "%" or "_".
    insertIndexedMessage(db, "pct-decoy", "account-1", "INBOX", 3, {
      subject: "Project 100X done",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    insertIndexedMessage(db, "under-decoy", "account-1", "INBOX", 4, {
      subject: "codeXbranch merge",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    // A literal backslash is also an escape character for LIKE. Leaving it out
    // of the "needs ESCAPE" test meant `%\%%`-style patterns matched the wrong
    // rows (17 vs 8 in the review's measurement), so it is pinned here.
    insertIndexedMessage(db, "slash", "account-1", "INBOX", 5, {
      subject: "path C:\\temp\\notes",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    insertIndexedMessage(db, "slash-decoy", "account-1", "INBOX", 6, {
      subject: "path C:/temp/notes",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });

    const percentHit = await app.inject({ method: "GET", url: "/api/messages?q=100%25" });
    expect(percentHit.statusCode).toBe(200);
    expect(percentHit.json().total).toBe(1);
    expect(percentHit.json().items[0].id).toBe("pct");

    const underscoreHit = await app.inject({ method: "GET", url: "/api/messages?q=code_branch" });
    expect(underscoreHit.statusCode).toBe(200);
    expect(underscoreHit.json().total).toBe(1);
    expect(underscoreHit.json().items[0].id).toBe("under");

    const slashHit = await app.inject({ method: "GET", url: "/api/messages?q=C%3A%5Ctemp" });
    expect(slashHit.statusCode).toBe(200);
    expect(slashHit.json().total).toBe(1);
    expect(slashHit.json().items[0].id).toBe("slash");

    // A bare percent must not behave as "match anything": it only hits the
    // message that actually contains a literal "%".
    const percentAlone = await app.inject({ method: "GET", url: "/api/messages?q=%25" });
    expect(percentAlone.statusCode).toBe(200);
    expect(percentAlone.json().total).toBe(1);
    expect(percentAlone.json().items[0].id).toBe("pct");

    // A lone backslash likewise matches only the row carrying one.
    const slashAlone = await app.inject({ method: "GET", url: "/api/messages?q=%5C" });
    expect(slashAlone.statusCode).toBe(200);
    expect(slashAlone.json().total).toBe(1);
    expect(slashAlone.json().items[0].id).toBe("slash");
  });

  it("combines the FTS predicate with account and folder filters", async () => {
    db = openDatabase(":memory:");
    insertAccount(db, "account-1");
    insertAccount(db, "account-2");
    app = await buildApp({ db, masterKey: MASTER_KEY });
    insertIndexedMessage(db, "a1-inbox", "account-1", "INBOX", 1, {
      subject: "Shared keyword",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    insertIndexedMessage(db, "a1-archive", "account-1", "Archive", 2, {
      subject: "Shared keyword",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    insertIndexedMessage(db, "a2-inbox", "account-2", "INBOX", 1, {
      subject: "Shared keyword",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });

    const scoped = await app.inject({ method: "GET", url: "/api/messages?accountId=account-1&q=Shared" });
    expect(scoped.statusCode).toBe(200);
    expect(scoped.json().total).toBe(1);
    expect(scoped.json().items[0].id).toBe("a1-inbox");

    const folderScoped = await app.inject({ method: "GET", url: "/api/messages?accountId=account-1&folder=Archive&q=Shared" });
    expect(folderScoped.statusCode).toBe(200);
    expect(folderScoped.json().total).toBe(1);
    expect(folderScoped.json().items[0].id).toBe("a1-archive");
  });

  it("searches every account and mailbox with scope=all, ignoring view restrictions", async () => {
    db = openDatabase(":memory:");
    insertAccount(db, "account-1");
    insertAccount(db, "account-2");
    app = await buildApp({ db, masterKey: MASTER_KEY });
    insertIndexedMessage(db, "a1-archive", "account-1", "Archive", 1, {
      subject: "Annual review",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    insertIndexedMessage(db, "a2-inbox", "account-2", "INBOX", 1, {
      subject: "Annual review",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    // Not in the unified inbox, so a scoped search must never see it.
    insertIndexedMessage(db, "a2-projects", "account-2", "Projects", 2, {
      subject: "Annual review",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });

    // The plain search is restricted to the unified inbox of the all-accounts
    // view (Archive and Projects are not inboxes).
    const scoped = await app.inject({ method: "GET", url: "/api/messages?q=Annual" });
    expect(scoped.statusCode).toBe(200);
    expect(scoped.json().total).toBe(1);
    expect(scoped.json().items[0].id).toBe("a2-inbox");

    // scope=all reaches every account and mailbox regardless of view flags.
    const global = await app.inject({ method: "GET", url: "/api/messages?q=Annual&scope=all" });
    expect(global.statusCode).toBe(200);
    expect(global.json().total).toBe(3);
    expect(new Set(global.json().items.map((item: { id: string }) => item.id))).toEqual(
      new Set(["a1-archive", "a2-inbox", "a2-projects"]),
    );

    // View/account restrictions are meaningless under scope=all; passing them
    // along does not narrow the result.
    const globalWithRestrictions = await app.inject({
      method: "GET",
      url: "/api/messages?accountId=account-1&folder=INBOX&q=Annual&scope=all",
    });
    expect(globalWithRestrictions.statusCode).toBe(200);
    expect(globalWithRestrictions.json().total).toBe(3);

    // Without q, scope=all is ignored so the endpoint never becomes an
    // unbounded full-database listing.
    const noQuery = await app.inject({ method: "GET", url: "/api/messages?scope=all" });
    expect(noQuery.statusCode).toBe(200);
    const inboxOnly = await app.inject({ method: "GET", url: "/api/messages" });
    expect(noQuery.json().total).toBe(inboxOnly.json().total);
    expect(noQuery.json().total).toBe(1);
  });

  it("keeps the index consistent when messages are removed", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY });
    insertIndexedMessage(db, "keep", "account-1", "INBOX", 1, {
      subject: "Keep me",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    insertIndexedMessage(db, "gone", "account-1", "INBOX", 2, {
      subject: "Remove me",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });

    db.prepare("DELETE FROM messages WHERE id = ?").run("gone");
    deleteMessageFts(db, "gone");

    const afterDelete = await app.inject({ method: "GET", url: "/api/messages?q=Remove" });
    expect(afterDelete.statusCode).toBe(200);
    expect(afterDelete.json().total).toBe(0);

    const kept = await app.inject({ method: "GET", url: "/api/messages?q=Keep" });
    expect(kept.statusCode).toBe(200);
    expect(kept.json().total).toBe(1);
    expect(kept.json().items[0].id).toBe("keep");
  });

  it("tells a missing index row apart from a duplicated one", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY });
    insertIndexedMessage(db, "kept", "account-1", "INBOX", 1, {
      subject: "Kept message",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    insertIndexedMessage(db, "dropped", "account-1", "INBOX", 2, {
      subject: "Dropped message",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });

    expect(messageFtsDrift(db)).toBeUndefined();

    // A second index row for an id that already has one: three rows for two
    // messages. `indexed` still equals `messages`, so only the raw row count
    // can see this, and it must not be reported as a missing message.
    db.prepare(`
      INSERT INTO messages_fts (message_id, subject, from_name, from_address, "to", "cc", "attachment", body)
      VALUES ('kept', 'duplicate row', 'S', 's@example.com', '', '', '', 'body')
    `).run();
    expect(messageFtsDrift(db)).toEqual({ messages: 2, indexed: 2, rows: 3 });

    // The shape of the failure the check exists for: the message row is there
    // but its index row is not, so the message silently stops matching.
    db.prepare("DELETE FROM messages_fts WHERE subject = 'duplicate row'").run();
    deleteMessageFts(db, "dropped");
    expect(messageFtsDrift(db)).toEqual({ messages: 2, indexed: 1, rows: 1 });
  });

  it("rebuilds the index only when the maintenance route is called", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY }, { localApiAccessToken: MAINTENANCE_TOKEN });
    insertIndexedMessage(db, "kept", "account-1", "INBOX", 1, {
      subject: "Kept message",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    insertIndexedMessage(db, "dropped", "account-1", "INBOX", 2, {
      subject: "Dropped message",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });
    deleteMessageFts(db, "dropped");

    // Nothing on the boot path repairs drift, so the index is still short
    // after building the app: the repair is the explicit call below.
    expect(messageFtsDrift(db)).toEqual({ messages: 2, indexed: 1, rows: 1 });

    const rebuilt = await app.inject({
      method: "POST",
      url: "/api/maintenance/message-search/rebuild",
      headers: { "x-nami-api-token": MAINTENANCE_TOKEN },
    });
    expect(rebuilt.statusCode).toBe(200);
    expect(rebuilt.json()).toEqual({
      ok: true,
      indexed: 2,
      skipped: [],
      before: { messages: 2, indexed: 1, rows: 1 },
      after: null,
    });
    expect(messageFtsDrift(db)).toBeUndefined();

    const found = await app.inject({
      method: "GET",
      url: "/api/messages?q=Dropped",
      headers: { "x-nami-api-token": MAINTENANCE_TOKEN },
    });
    expect(found.statusCode).toBe(200);
    expect(found.json().items.map((item: { id: string }) => item.id)).toEqual(["dropped"]);
  });

  it("does not expose the rebuild route when no local API token is configured", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY });

    // Token-less is browser development, where a page in the same browser could
    // otherwise POST to loopback and block the event loop for the length of a
    // rebuild. The route is absent rather than merely guarded.
    const response = await app.inject({ method: "POST", url: "/api/maintenance/message-search/rebuild" });
    expect(response.statusCode).toBe(404);
  });

  it("answers 409 instead of queueing a second rebuild", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY }, { localApiAccessToken: MAINTENANCE_TOKEN });
    insertIndexedMessage(db, "kept", "account-1", "INBOX", 1, {
      subject: "Kept message",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "body",
    });

    const requests = [0, 1].map(() => app.inject({
      method: "POST",
      url: "/api/maintenance/message-search/rebuild",
      headers: { "x-nami-api-token": MAINTENANCE_TOKEN },
    }));
    const statuses = (await Promise.all(requests)).map((response) => response.statusCode).sort();
    expect(statuses).toEqual([200, 409]);
  });

  it("re-indexes updated payload text so old content stops matching", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY });
    insertIndexedMessage(db, "updated", "account-1", "INBOX", 1, {
      subject: "Old title",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "old body",
    });

    const oldMatch = await app.inject({ method: "GET", url: "/api/messages?q=Old%20title" });
    expect(oldMatch.json().total).toBe(1);

    indexMessageFts(db, "updated", {
      subject: "New title",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "new body",
    });

    const newMatch = await app.inject({ method: "GET", url: "/api/messages?q=New%20title" });
    expect(newMatch.statusCode).toBe(200);
    expect(newMatch.json().total).toBe(1);
    expect(newMatch.json().items[0].id).toBe("updated");

    const stale = await app.inject({ method: "GET", url: "/api/messages?q=Old%20title" });
    expect(stale.json().total).toBe(0);
  });

  it("rebuilds the index from decrypted payloads for legacy rows", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY });
    // A legacy row has no encrypted payload; messagePayloadForRow falls back
    // to the plaintext columns, so a rebuild still indexes it.
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, subject, from_name, from_address, to_json,
        sent_at, snippet, text_body, html_body, flags_json, has_attachments,
        size, created_at, encrypted_payload, payload_version
      ) VALUES (?, 'account-1', 'INBOX', ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, 0, ?, NULL, 0)
    `).run("legacy-1", 1, "Legacy subject", "Old", "old@example.com", "[]", now, "legacy", "legacy body", "", now);

    expect(ftsIndexedMessageCount(db)).toBe(0);
    expect(rebuildMessageFtsIndex(db, MASTER_KEY)).toEqual({ indexed: 1, skipped: [] });
    expect(ftsIndexedMessageCount(db)).toBe(1);

    const hit = await app.inject({ method: "GET", url: "/api/messages?q=Legacy" });
    expect(hit.statusCode).toBe(200);
    expect(hit.json().total).toBe(1);
    expect(hit.json().items[0].id).toBe("legacy-1");
    expect(hit.json().items[0].subject).toBe("Legacy subject");
  });

  it("preserves the encrypted payload contract while indexing", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    insertIndexedMessage(db, "encrypted-1", "account-1", "INBOX", 1, {
      subject: "Sensitive plan",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "secret body",
    });
    const row = db.prepare("SELECT * FROM messages WHERE id = ?").get("encrypted-1") as MessageStorageRow;
    // The stored payload must stay encrypted; plaintext only exists in the
    // FTS mirror, never in the messages row.
    expect(String(row.encrypted_payload)).not.toContain("Sensitive plan");
    const payload = messagePayloadForRow(row, MASTER_KEY);
    expect(payload.subject).toBe("Sensitive plan");
    expect(payload.textBody).toBe("secret body");
  });

  it("skips a row whose payload cannot be decrypted, reports its id, and keeps the rest searchable", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    // Build the app before the poisoned row exists: the startup migration's
    // decryptability proof deliberately refuses a store with an unreadable row,
    // and this test is about the rebuild's own skip-and-report behaviour.
    app = await buildApp({ db, masterKey: MASTER_KEY });
    insertIndexedMessage(db, "good-1", "account-1", "INBOX", 1, {
      subject: "Searchable subject",
      fromName: "S",
      fromAddress: "s@example.com",
      textBody: "searchable body",
    });
    // Not a NAMIENC envelope: messagePayloadForRow throws on it.
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO messages (id, account_id, mailbox, uid, created_at, encrypted_payload, payload_version)
      VALUES ('bad-1', 'account-1', 'INBOX', 2, ?, 'not-an-envelope', 1)
    `).run(now);

    const result = rebuildMessageFtsIndex(db, MASTER_KEY);
    expect(result).toEqual({ indexed: 1, skipped: ["bad-1"] });
    expect(ftsIndexedMessageCount(db)).toBe(1);

    const hit = await app.inject({ method: "GET", url: "/api/messages?q=Searchable" });
    expect(hit.statusCode).toBe(200);
    expect(hit.json().total).toBe(1);
    expect(hit.json().items[0].id).toBe("good-1");
    const skipped = await app.inject({ method: "GET", url: "/api/messages?q=not-an-envelope" });
    expect(skipped.json().total).toBe(0);
  });

  it("rebuilds every row when the mailbox is larger than one rebuild page", async () => {
    db = openDatabase(":memory:");
    insertAccount(db);
    app = await buildApp({ db, masterKey: MASTER_KEY });
    const now = new Date().toISOString();
    const insert = db.prepare(`
      INSERT INTO messages (id, account_id, mailbox, uid, created_at, encrypted_payload, payload_version)
      VALUES (?, 'account-1', 'INBOX', ?, ?, ?, ?)
    `);
    db.transaction(() => {
      for (let index = 0; index < 250; index += 1) {
        const id = `bulk-${String(index).padStart(3, "0")}`;
        const columns = protectedMessageColumns(MASTER_KEY, id, "account-1", {
          messageId: `<${id}@example.com>`,
          subject: `Bulk subject ${index}`,
          fromName: "Bulk",
          fromAddress: "bulk@example.com",
          to: [],
          cc: [],
          inReplyTo: null,
          references: [],
          snippet: "",
          textBody: `bulk body ${index}`,
          htmlBody: "",
          attachments: null,
        });
        insert.run(id, index + 1, now, columns.encryptedPayload, columns.payloadVersion);
      }
    })();

    // 250 > the 200-row page, so this fails unless the keyset advances.
    const result = rebuildMessageFtsIndex(db, MASTER_KEY);
    expect(result).toEqual({ indexed: 250, skipped: [] });
    expect(ftsIndexedMessageCount(db)).toBe(250);
  });
});
