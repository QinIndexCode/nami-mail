import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db.js";
import { seedRecoveryFixture } from "./helpers/recovery-fixture.js";
import { acceptFlagsTask } from "../src/tasks/kinds/flags.js";
import { acceptMoveTask } from "../src/tasks/kinds/move.js";
import { settleTask, taskRow, openTaskPayload, recordTask, deliveryTaskList, taskItems } from "../src/tasks/store.js";
import { retryTaskItems, taskRecoveryDetails } from "../src/tasks/recovery.js";
import { registerTaskRecoveryRoutes } from "../src/routes/task-recovery.js";
import { createOutboundAttachment } from "../src/outbound-attachments.js";
import { markSubmissionFailed, markSubmissionSubmitted, markSubmissionUnknownDelivery, prepareSubmission } from "../src/outbox.js";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function fixture() {
  const db = openDatabase(":memory:"); cleanups.push(() => { db.close(); });
  const key = Buffer.alloc(32, 17); seedRecoveryFixture(db, key);
  const scheduler = { start: vi.fn() }; return { db, key, scheduler, deps: { db, masterKey: key, scheduler } };
}
describe("user task recovery", () => {
  it("reasserts an unchanged local flag through the existing acceptance and prevents duplicate recovery", () => {
    const f = fixture(); const [original] = acceptFlagsTask(f.deps, { messageIds: ["message"], patch: { seen: true } }).handles;
    settleTask(f.db, original!.id, "failed", null);
    expect(taskRecoveryDetails(f.db, f.key, original!.id)?.items[0]?.eligible).toBe(true);
    const result = retryTaskItems(f.deps, original!.id, ["message"]);
    expect(result.retried).toBe(1);
    const child = taskRow(f.db, result.taskIds[0]!)!;
    expect(child.parent_id).toBe(original!.id);
    expect(openTaskPayload<{ entries: Array<{ add: string[] }> }>(f.key, child)?.entries[0]?.add).toEqual(["\\Seen"]);
    expect(retryTaskItems(f.deps, original!.id, ["message"]).retried).toBe(0);
  });
  it("groups selected flag retries by requested patch and starts them once", () => {
    const f = fixture();
    const insert = f.db.prepare(`INSERT INTO messages
      (id, account_id, mailbox, uid, subject, from_name, from_address, sent_at, snippet, text_body, html_body, flags_json, has_attachments, size, created_at)
      SELECT ?, account_id, mailbox, ?, '', '', '', sent_at, '', '', '', ?, 0, 0, created_at FROM messages WHERE id = 'message'`);
    insert.run("second", 2, "[]");
    insert.run("read", 3, JSON.stringify(["\\Seen"]));
    const ids = ["message", "second", "read"];
    const [batch] = acceptFlagsTask(f.deps, { messageIds: ids, patch: { seen: true, flagged: true } }).handles;
    settleTask(f.db, batch!.id, "failed", null);
    f.scheduler.start.mockClear();

    const retry = retryTaskItems(f.deps, batch!.id, ids);
    expect(retry).toMatchObject({ retried: 3, skipped: 0 });
    expect(retry.taskIds.map((id) => taskItems(f.db, id).map((item) => item.message_id))).toEqual([["message", "second"], ["read"]]);
    expect(f.scheduler.start.mock.calls).toEqual(retry.taskIds.map((id) => [id]));
  });
  it("falls back to the position check for a completed slice with a pre-outcome failed count", () => {
    const f = fixture();
    const [original] = acceptFlagsTask(f.deps, { messageIds: ["message"], patch: { seen: true } }).handles;
    // Upgrade-era shape: the task completed with a failed count (the legacy batch
    // ledger knew an item did not land) but no per-item latch exists. It must not
    // be reported as applied just because no item says "failed".
    f.db.prepare("UPDATE tasks SET status='completed', completed_at=?, updated=0, failed=1 WHERE id=?")
      .run(Date.now(), original!.id);
    expect(taskRecoveryDetails(f.db, f.key, original!.id)?.items[0]).toMatchObject({ eligible: true, reason: "ready" });
  });
  it("refuses superseded actions and changed UID generations", () => {
    const f = fixture(); const [original] = acceptFlagsTask(f.deps, { messageIds: ["message"], patch: { seen: true } }).handles;
    settleTask(f.db, original!.id, "failed", null);
    f.db.prepare("UPDATE folders SET uid_validity='999' WHERE path='INBOX'").run();
    expect(taskRecoveryDetails(f.db, f.key, original!.id)?.items[0]?.reason).toBe("syncRequired");
    f.db.prepare("UPDATE folders SET uid_validity='123' WHERE path='INBOX'").run();
    acceptFlagsTask(f.deps, { messageIds: ["message"], patch: { seen: false } });
    expect(taskRecoveryDetails(f.db, f.key, original!.id)?.items[0]?.reason).toBe("superseded");
    expect(retryTaskItems(f.deps, original!.id, ["message"]).taskIds).toEqual([]);
  });
  it("never retries a move already delivered or an unknown send and persists dismissal", async () => {
    const f = fixture(); const original = acceptMoveTask(f.deps, { messageIds: ["message"], destination: { target: "archive" } }).handles[0]!;
    settleTask(f.db, original.id, "failed", null);
    f.db.prepare("UPDATE messages SET mailbox='Archive',pending_move_destination=NULL,pending_move_state=NULL").run();
    expect(taskRecoveryDetails(f.db, f.key, original.id)?.items[0]?.reason).toBe("delivered");
    const send = recordTask(f.db, f.key, { accountId: "account", kind: "send" }); settleTask(f.db, send, "unknown_delivery", null);
    const app = Fastify(); registerTaskRecoveryRoutes(app, { db: f.db, masterKey: f.key }, f.scheduler); cleanups.push(() => app.close());
    expect((await app.inject({ method: "POST", url: `/api/tasks/${send}/retry`, payload: { messageIds: ["message"] } })).json()).toMatchObject({ retried: 0 });
    expect(deliveryTaskList(f.db).attention.map((row) => row.id)).toContain(send);
    await app.inject({ method: "POST", url: `/api/tasks/${send}/dismiss`, payload: { acknowledge: true } });
    expect(deliveryTaskList(f.db).attention.map((row) => row.id)).not.toContain(send);
  });
  it("recovers private body, threading and only rejected BCC, cloning available attachments and reporting missing ones", async () => {
    const f = fixture(); const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nami-retry-"));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = createOutboundAttachment(f.db, directory, f.key, { accountId: "account", filename: "notes.txt", contentType: "text/plain", content: Buffer.from("notes") });
    const submission = prepareSubmission(f.db, f.key, { accountId: "account", accountEmail: "me@example.test", request: {
      to: ["accepted@example.test"], bcc: ["rejected@example.test"], subject: "Private retry", text: "Original complete body", inReplyTo: "<root@example.test>", attachmentTokens: [file.token, "out_00000000-0000-0000-0000-000000000000"] } }).submission;
    markSubmissionSubmitted(f.db, f.key, submission.id, "<sent@example.test>", { accepted: ["accepted@example.test"], rejected: [{ address: "rejected@example.test", responseCode: 550 }] });
    const app = Fastify(); registerTaskRecoveryRoutes(app, { db: f.db, masterKey: f.key, outboundAttachmentDirectory: directory }, f.scheduler); cleanups.push(() => app.close());
    const response = await app.inject({ method: "POST", url: `/api/submissions/${submission.id}/retry-draft`, payload: {} });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ missingAttachments: 1, draft: { to: "", bcc: "rejected@example.test", text: "Original complete body", inReplyTo: "<root@example.test>", recoveryMissingAttachments: 1 } });
    expect(response.json().draft.attachments[0].token).not.toBe(file.token);
    expect(f.scheduler.start).not.toHaveBeenCalled();
  });
  it("requires explicit acknowledgment for unknown delivery and refuses retries of successful sends", async () => {
    const f = fixture(); const submission = prepareSubmission(f.db, f.key, { accountId: "account", accountEmail: "me@example.test", request: { to: ["ada@example.test"], subject: "Review", text: "", html: "<p>Original <strong>HTML</strong> body.</p>", attachmentTokens: [] } }).submission;
    const app = Fastify(); registerTaskRecoveryRoutes(app, { db: f.db, masterKey: f.key }, f.scheduler); cleanups.push(() => app.close());
    const url = `/api/submissions/${submission.id}/retry-draft`;
    markSubmissionUnknownDelivery(f.db, f.key, submission.id, "connection_reset", "unknown");
    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(409);
    const recovered = await app.inject({ method: "POST", url, payload: { confirmUnknown: true } });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json().draft.text).toContain("Original HTML body.");
    markSubmissionFailed(f.db, f.key, submission.id, "fixture", "fixture");
    markSubmissionSubmitted(f.db, f.key, submission.id, "<sent@example.test>");
    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(409);
  });

  it("refuses a recovery draft while an older failed ledger entry still has an active send task", async () => {
    const f = fixture();
    const submission = prepareSubmission(f.db, f.key, { accountId: "account", accountEmail: "me@example.test", request: {
      to: ["ada@example.test"], subject: "Automatic retry", text: "First SMTP attempt was refused", attachmentTokens: [],
    } }).submission;
    const taskId = recordTask(f.db, f.key, { accountId: "account", kind: "send", submissionId: submission.id });
    markSubmissionFailed(f.db, f.key, submission.id, "fixture", "Temporary refusal");
    const app = Fastify(); registerTaskRecoveryRoutes(app, { db: f.db, masterKey: f.key }, f.scheduler); cleanups.push(() => app.close());
    const url = `/api/submissions/${submission.id}/retry-draft`;

    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(409);
    settleTask(f.db, taskId, "failed", null);
    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(200);
  });
});
