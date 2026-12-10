import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db.js";
import { applyAgentStoreSchema } from "../src/agent/schema.js";
import { AGENT_STORE_MINIMUM_READER_VERSION, AGENT_STORE_SCHEMA_VERSION } from "../src/agent/schema-shape.js";
import { PortableBackupService } from "../src/portable-backup.js";
import { RESTORE_LEGACY_MARKER, assertRestorableAgentStore, openBackupDatabase, resolveBackupStorage } from "../src/portable-backup-storage.js";
import { decodeBackup, encodeBackup, type BackupFrame } from "../src/portable-backup-format.js";
import { seedRecoveryFixture } from "./helpers/recovery-fixture.js";
import { createContact, listContacts } from "../src/contacts.js";
import { createCalendarEvent, listCalendarEvents } from "../src/calendar.js";
import { getAppSettings, updateAppSettings } from "../src/settings.js";
import { createOutboundAttachment, resolveOutboundAttachments } from "../src/outbound-attachments.js";
import { markSubmissionFailed, markSubmissionSubmitted, prepareSubmission, submissionForId } from "../src/outbox.js";
import { registerTaskRecoveryRoutes } from "../src/routes/task-recovery.js";
import { claimTaskRow, recordTask, releaseTaskForRetry, settleTask, taskRow } from "../src/tasks/store.js";
import { messagePayloadForRow, type MessageStorageRow } from "../src/message-storage.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
const password = "synthetic-password-123";
async function collect(source: AsyncIterable<Buffer>) { const chunks = []; for await (const chunk of source) chunks.push(chunk); return Buffer.concat(chunks); }
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nami-portable-"));
  cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourceKey = Buffer.alloc(32, 21); const targetKey = Buffer.alloc(32, 22);
  const originalDatabasePath = path.join(directory, "original.db");
  const sourcePath = path.join(directory, "source.db");
  const db = openDatabase(sourcePath, { encryptionKey: sourceKey }); cleanups.push(() => db.close());
  seedRecoveryFixture(db, sourceKey);
  const settings = { db, masterKey: sourceKey, hostKey: sourceKey, originalDatabasePath: sourcePath,
    backgroundDirectory: path.join(directory, "backgrounds"), outboundDirectory: path.join(directory, "outbound") };
  const source = new PortableBackupService(settings);
  const target = new PortableBackupService({ ...settings, hostKey: targetKey, originalDatabasePath });
  return { db, directory, source, target, sourceKey, targetKey, originalDatabasePath, settings };
}
describe("portable application backup", () => {
  it("restores across host keys, retains private local data and attachments, and pauses pending external effects", async () => {
    const f = fixture();
    createContact(f.db, f.sourceKey, { name: "Ada", email: "ada@example.test" });
    createCalendarEvent(f.db, f.sourceKey, { title: "Private meeting", startAt: "2026-11-07T01:00:00Z", endAt: "2026-11-07T02:00:00Z" });
    updateAppSettings(f.db, { autoReply: { enabled: true } });
    const attachment = createOutboundAttachment(f.db, f.settings.outboundDirectory, f.sourceKey, { accountId: "account", filename: "notes.txt", contentType: "text/plain", content: Buffer.from("attachment secret") });
    const submission = prepareSubmission(f.db, f.sourceKey, { accountId: "account", accountEmail: "me@example.test", request: { to: ["ada@example.test"], subject: "Pending", text: "Private draft", attachmentTokens: [attachment.token] } }).submission;
    const task = recordTask(f.db, f.sourceKey, { accountId: "account", kind: "send", submissionId: submission.id });
    fs.writeFileSync(f.originalDatabasePath, "existing data must remain");
    const archive = await collect(f.source.export(password));
    expect(archive.includes(Buffer.from("Private subject"))).toBe(false);
    expect(archive.includes(f.sourceKey)).toBe(false);
    const preview = await f.target.preview(Readable.from([archive]), password);
    expect(preview.counts).toMatchObject({ accounts: 1, messages: 1, contacts: 1, calendar_events: 1 });
    expect(fs.readFileSync(f.originalDatabasePath, "utf8")).toBe("existing data must remain");
    expect(resolveBackupStorage(f.originalDatabasePath, f.targetKey).databasePath).toBe(f.originalDatabasePath);
    await f.target.activate(preview.id);
    const restored = resolveBackupStorage(f.originalDatabasePath, f.targetKey);
    expect(restored.masterKey.equals(f.sourceKey)).toBe(true);
    const db = openBackupDatabase(restored.databasePath, restored.masterKey, false);
    try {
      expect(listContacts(db, restored.masterKey)).toHaveLength(1);
      expect(listCalendarEvents(db, restored.masterKey)[0]?.title).toBe("Private meeting");
      expect(getAppSettings(db).autoReply.enabled).toBe(false);
      expect(taskRow(db, task)?.status).toBe("cancelled");
      expect(submissionForId(db, restored.masterKey, submission.id)?.deliveryStatus).toBe("unknown_delivery");
      expect(messagePayloadForRow(db.prepare("SELECT * FROM messages WHERE id='message'").get() as MessageStorageRow, restored.masterKey).textBody).toBe("Private body");
      expect(resolveOutboundAttachments(db, path.join(path.dirname(restored.databasePath), "outbound-attachments"), restored.masterKey, "account", [attachment.token])[0]?.content.toString()).toBe("attachment secret");
    } finally { db.close(); restored.masterKey.fill(0); }
    expect(fs.readFileSync(f.originalDatabasePath, "utf8")).toBe("existing data must remain");
  });
  it("requires a delivery check after restoring an old failed submission that was still retrying", async () => {
    const f = fixture();
    const prepareSend = (subject: string) => prepareSubmission(f.db, f.sourceKey, {
      accountId: "account", accountEmail: "me@example.test",
      request: { to: ["ada@example.test"], subject, text: "Draft from the snapshot", attachmentTokens: [] },
    }).submission.id;
    const retrying = prepareSend("Retry scheduled");
    const failed = prepareSend("Retries exhausted");
    const sent = prepareSend("Already sent");
    const retryingTask = recordTask(f.db, f.sourceKey, { accountId: "account", kind: "send", submissionId: retrying });
    const failedTask = recordTask(f.db, f.sourceKey, { accountId: "account", kind: "send", submissionId: failed });
    const sentTask = recordTask(f.db, f.sourceKey, { accountId: "account", kind: "send", submissionId: sent });
    const refusal = { code: "connection_refused", message: "Synthetic SMTP refusal" };
    claimTaskRow(f.db, retryingTask);
    markSubmissionFailed(f.db, f.sourceKey, retrying, refusal.code, refusal.message);
    releaseTaskForRetry(f.db, retryingTask, Date.now() + 1_000, Date.now(), refusal);
    markSubmissionFailed(f.db, f.sourceKey, failed, refusal.code, refusal.message);
    settleTask(f.db, failedTask, "failed", refusal);
    claimTaskRow(f.db, sentTask);
    markSubmissionSubmitted(f.db, f.sourceKey, sent, "<sent@example.test>");

    const archive = await collect(f.source.export(password));
    const preview = await f.target.preview(Readable.from([archive]), password);
    await f.target.activate(preview.id);
    const restored = resolveBackupStorage(f.originalDatabasePath, f.targetKey);
    const db = openBackupDatabase(restored.databasePath, restored.masterKey, false);
    const app = Fastify();
    try {
      registerTaskRecoveryRoutes(app, { db, masterKey: restored.masterKey }, { start() {} });
      const recoverDraft = (id: string, payload = {}) => app.inject({
        method: "POST", url: `/api/submissions/${id}/retry-draft`, payload,
      });

      expect(taskRow(db, retryingTask)).toMatchObject({ status: "cancelled", error_code: "backup_restored" });
      expect(submissionForId(db, restored.masterKey, retrying)).toMatchObject({ deliveryStatus: "unknown_delivery", errorCode: "backup_restored" });
      expect((await recoverDraft(retrying)).statusCode).toBe(409);
      const acknowledged = await recoverDraft(retrying, { confirmUnknown: true });
      expect(acknowledged.statusCode).toBe(200);
      expect(acknowledged.json()).toMatchObject({ draft: { subject: "Retry scheduled", text: "Draft from the snapshot" } });

      expect(taskRow(db, failedTask)).toMatchObject({ status: "failed" });
      expect(submissionForId(db, restored.masterKey, failed)).toMatchObject({ deliveryStatus: "failed", errorCode: refusal.code });
      expect((await recoverDraft(failed)).statusCode).toBe(200);
      expect(submissionForId(db, restored.masterKey, sent)).toMatchObject({ deliveryStatus: "submitted" });
      expect((await recoverDraft(sent, { confirmUnknown: true })).statusCode).toBe(409);
    } finally { await app.close(); db.close(); restored.masterKey.fill(0); }
  });
  it("rejects wrong passwords, tampering and truncation without activating a restore", async () => {
    const f = fixture(); const archive = await collect(f.source.export(password));
    const changed = Buffer.from(archive); changed[100] = changed[100]! ^ 1;
    for (const [bytes, secret] of [[archive, "wrong-password-123"], [changed, password], [archive.subarray(0, -6), password]] as const) {
      await expect(f.target.preview(Readable.from([bytes]), secret)).rejects.toThrow();
      expect(resolveBackupStorage(f.originalDatabasePath, f.targetKey).databasePath).toBe(f.originalDatabasePath);
    }
    expect(fs.readdirSync(path.join(f.directory, "restored-data"))).toEqual([]);
  });
  it("serializes activation and discard so no startup pointer can outlive its directory", async () => {
    const f = fixture();
    const archive = await collect(f.source.export(password));

    // Discard begins first and yields inside the directory removal; activation
    // arrives while that removal is still in flight. Without the mutex the
    // pointer is written in the gap and then its directory is deleted beneath
    // it, so the next startup would refuse to open the application.
    const first = await f.target.preview(Readable.from([archive]), password);
    const [discardResult, activateResult] = await Promise.allSettled([
      f.target.discard(first.id),
      f.target.activate(first.id),
    ]);
    expect(discardResult.status).toBe("fulfilled");
    expect(activateResult.status).toBe("rejected");
    const afterDiscard = resolveBackupStorage(f.originalDatabasePath, f.targetKey);
    expect(afterDiscard.databasePath).toBe(f.originalDatabasePath);
    afterDiscard.masterKey.fill(0);

    // The other order: activation wins, and discard must refuse rather than
    // delete the directory the pointer just adopted.
    const second = await f.target.preview(Readable.from([archive]), password);
    const [activateFirst, discardSecond] = await Promise.allSettled([
      f.target.activate(second.id),
      f.target.discard(second.id),
    ]);
    expect(activateFirst.status).toBe("fulfilled");
    expect(discardSecond.status).toBe("rejected");
    const restored = resolveBackupStorage(f.originalDatabasePath, f.targetKey);
    expect(restored.databasePath).toBe(path.join(f.directory, "restored-data", second.id, "database.sqlite"));
    restored.masterKey.fill(0);
  });
  it("keeps the restore queue running after a rejected action", async () => {
    const f = fixture();
    const archive = await collect(f.source.export(password));
    const active = await f.target.preview(Readable.from([archive]), password);
    await f.target.activate(active.id);
    const spare = await f.target.preview(Readable.from([archive]), password);

    // Both are queued before either runs. The first is refused because its
    // directory is the activated one; that rejection must not strand the action
    // queued behind it.
    const rejected = f.target.discard(active.id);
    const proceeds = f.target.discard(spare.id);
    await expect(rejected).rejects.toThrow(/activated restore cannot be discarded/u);
    await expect(proceeds).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(f.directory, "restored-data", spare.id))).toBe(false);
  });
  it("retains every activated restore generation, not only the one the startup pointer names", async () => {
    const f = fixture();
    const archive = await collect(f.source.export(password));
    const first = await f.target.preview(Readable.from([archive]), password);
    await f.target.activate(first.id);
    const second = await f.target.preview(Readable.from([archive]), password);
    await f.target.activate(second.id);

    // The pointer now names `second`. `first` is an activated generation the
    // documentation says is retained, so it must not be discardable just because
    // it stopped being current.
    await expect(f.target.discard(first.id)).rejects.toThrow(/activated restore cannot be discarded/u);
    const firstDirectory = path.join(f.directory, "restored-data", first.id);
    expect(fs.existsSync(path.join(firstDirectory, "database.sqlite"))).toBe(true);
    expect(fs.existsSync(path.join(firstDirectory, "preview.enc"))).toBe(true);

    await expect(f.target.discard(second.id)).rejects.toThrow(/activated restore cannot be discarded/u);

    // A preview that was never activated is still disposable.
    const spare = await f.target.preview(Readable.from([archive]), password);
    await expect(f.target.discard(spare.id)).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(f.directory, "restored-data", spare.id))).toBe(false);
  });

  it("rolls back only the activation marker a failed first activation created", async () => {
    const f = fixture();
    const archive = await collect(f.source.export(password));
    const preview = await f.target.preview(Readable.from([archive]), password);
    const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("pointer write failed"); });
    try {
      await expect(f.target.activate(preview.id)).rejects.toThrow("pointer write failed");
    } finally { rename.mockRestore(); }

    // The pointer never adopted the directory, so this call's marker is the only
    // protection it had; leaving it behind would make an unused preview
    // permanently undeletable.
    expect(resolveBackupStorage(f.originalDatabasePath, f.targetKey).databasePath).toBe(f.originalDatabasePath);
    await expect(f.target.discard(preview.id)).resolves.toBeUndefined();
  });

  it("keeps the marker of an already-activated directory when re-activation fails", async () => {
    const f = fixture();
    const archive = await collect(f.source.export(password));
    const first = await f.target.preview(Readable.from([archive]), password);
    await f.target.activate(first.id);
    const second = await f.target.preview(Readable.from([archive]), password);
    await f.target.activate(second.id);
    const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("pointer write failed"); });
    try {
      await expect(f.target.activate(first.id)).rejects.toThrow("pointer write failed");
    } finally { rename.mockRestore(); }

    // The failed call did not create that marker; it records the earlier
    // activation and must keep protecting the generation.
    await expect(f.target.discard(first.id)).rejects.toThrow(/activated restore cannot be discarded/u);
  });

  it("protects restore directories left by builds without per-directory markers", async () => {
    const f = fixture();
    // An older build left an unmarked directory; this is the first start of the
    // build that scans for them.
    const legacyId = randomUUID();
    const legacyDirectory = path.join(f.directory, "restored-data", legacyId);
    fs.mkdirSync(legacyDirectory, { recursive: true });
    fs.writeFileSync(path.join(legacyDirectory, "database.sqlite"), "legacy database");
    fs.writeFileSync(path.join(legacyDirectory, "preview.enc"), "legacy preview");
    const upgraded = new PortableBackupService(f.settings);

    // Whether it was ever activated is unknowable, so it is kept as protected
    // history rather than risking deletion of an activated generation.
    const marker = path.join(legacyDirectory, RESTORE_LEGACY_MARKER);
    expect(fs.existsSync(marker)).toBe(true);
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toMatchObject({ activation: "unknown" });
    await expect(upgraded.discard(legacyId)).rejects.toThrow(/protected history/u);
    expect(fs.existsSync(path.join(legacyDirectory, "database.sqlite"))).toBe(true);

    // Previews created after the one-time scan keep the normal discard path.
    const archive = await collect(f.source.export(password));
    const fresh = await upgraded.preview(Readable.from([archive]), password);
    await expect(upgraded.discard(fresh.id)).resolves.toBeUndefined();
  });

  it("rejects authenticated unsafe file paths and incomplete file declarations", async () => {
    const f = fixture();
    for (const entry of [{ path: "../escape", size: 0 }, { path: "database.sqlite", size: 10 }]) {
      async function* frames(): AsyncGenerator<BackupFrame> {
        yield { type: "metadata", value: { version: 1, schemaVersion: 5, createdAt: new Date().toISOString(), masterKey: f.sourceKey.toString("base64url") } };
        yield { type: "file", ...entry }; yield { type: "file-end" }; yield { type: "end" };
      }
      await expect(f.target.preview(Readable.from([await collect(encodeBackup(frames(), password))]), password)).rejects.toThrow();
    }
    expect(fs.existsSync(path.join(f.directory, "escape"))).toBe(false);
  });

  it("records the Agent store version in metadata and re-validates it", async () => {
    const f = fixture();
    applyAgentStoreSchema(f.db);
    const archive = await collect(f.source.export(password));
    const frames: BackupFrame[] = [];
    for await (const frame of decodeBackup(Readable.from([archive]), password)) frames.push(frame);
    expect(frames[0]).toMatchObject({
      type: "metadata",
      value: {
        agentStore: {
          schemaVersion: AGENT_STORE_SCHEMA_VERSION,
          minimumReaderVersion: AGENT_STORE_MINIMUM_READER_VERSION,
        },
      },
    });
    await expect(f.target.preview(Readable.from([archive]), password)).resolves.toMatchObject({ files: 1 });
  });

  it("refuses a backup whose Agent store requires a newer runtime", () => {
    const db = openDatabase(":memory:");
    applyAgentStoreSchema(db);
    expect(assertRestorableAgentStore(db)).toEqual({
      schema_version: AGENT_STORE_SCHEMA_VERSION,
      minimum_reader_version: AGENT_STORE_MINIMUM_READER_VERSION,
    });
    db.prepare("UPDATE agent_store_schema SET minimum_reader_version = ? WHERE id = 1")
      .run(AGENT_STORE_SCHEMA_VERSION + 1);
    expect(() => assertRestorableAgentStore(db)).toThrow(/newer Nami Mail Runtime/u);
    db.close();
  });

  it("refuses Agent tables without a version row", () => {
    const db = openDatabase(":memory:");
    db.exec("CREATE TABLE agent_memory_records (record_id TEXT PRIMARY KEY)");
    expect(() => assertRestorableAgentStore(db)).toThrow(/no schema version/u);
    db.close();
  });
});
