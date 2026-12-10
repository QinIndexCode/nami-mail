import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { decryptTextEnvelope, encryptTextEnvelope, deriveEncryptionKey } from "./crypto.js";
import { databaseKeyLiteral } from "./database-encryption.js";
import { loadDatabaseConstructor } from "./native-sqlite.js";
import { SCHEMA_VERSION, type DatabaseHandle } from "./db.js";
import { markSubmissionUnknownDelivery } from "./outbox.js";
import { BackupError } from "./portable-backup-format.js";
import {
  assertAgentStoreVersionSupported,
  tableExists,
  versionRow,
  type AgentStoreVersionRow,
} from "./agent/schema-shape.js";

export const restoreIdSchema = z.uuid();
/**
 * Per-directory activation state.
 *
 * The startup pointer names only the generation currently in use; activating a
 * second restore re-points it. These markers live inside each restore directory
 * so an earlier generation stays recognisable as activated history, and so a
 * directory left by a build without markers can be protected conservatively.
 */
export const RESTORE_ACTIVATED_MARKER = "restore-activated";
export const RESTORE_LEGACY_MARKER = "restore-legacy-protected";
/** Written when this build creates and fully verifies a preview. */
export const RESTORE_PREVIEW_MARKER = "restore-preview";
const pointerFile = "active-restore.enc";
const pointerSchema = z.object({ id: restoreIdSchema, masterKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/u) }).strict();
function restoreRoot(originalDatabasePath: string): string {
  return path.resolve(path.dirname(originalDatabasePath), "restored-data");
}
export function restoreDirectory(originalDatabasePath: string, id: string): string {
  const root = restoreRoot(originalDatabasePath);
  const directory = path.resolve(root, restoreIdSchema.parse(id));
  if (path.dirname(directory) !== root) throw new BackupError("Invalid restore directory.");
  return directory;
}

/**
 * Protects restore directories this build cannot recognise.
 *
 * A directory created by an older build has no marker, so whether it was ever
 * activated is unknowable from the filesystem. Deleting an activated generation
 * destroys data the documentation says is retained, while keeping an unused
 * preview only costs disk; the conservative choice is to mark it as protected
 * history. Every build-created preview carries a marker from creation, so this
 * pass only ever touches directories that predate it; there is no one-time
 * stamp, which keeps the judgement correct even when the active generation (and
 * therefore the database that would hold such a stamp) changes.
 */
export function protectLegacyRestoreDirectories(originalDatabasePath: string): void {
  const root = restoreRoot(originalDatabasePath);
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !restoreIdSchema.safeParse(entry.name).success) continue;
    const directory = path.join(root, entry.name);
    if (
      fs.existsSync(path.join(directory, RESTORE_PREVIEW_MARKER))
      || fs.existsSync(path.join(directory, RESTORE_ACTIVATED_MARKER))
      || fs.existsSync(path.join(directory, RESTORE_LEGACY_MARKER))
    ) continue;
    fs.writeFileSync(
      path.join(directory, RESTORE_LEGACY_MARKER),
      JSON.stringify({ protectedAt: new Date().toISOString(), activation: "unknown" }),
      { mode: 0o600 },
    );
  }
}
function withHostKey<T>(key: Buffer, action: (derived: Buffer) => T): T {
  const derived = deriveEncryptionKey(key, "portable-restore-pointer-v1");
  try { return action(derived); } finally { derived.fill(0); }
}
export function resolveBackupStorage(originalDatabasePath: string, hostKey: Buffer): { databasePath: string; masterKey: Buffer } {
  const pointer = path.join(path.dirname(originalDatabasePath), pointerFile);
  if (!fs.existsSync(pointer)) return { databasePath: originalDatabasePath, masterKey: Buffer.from(hostKey) };
  const parsed = withHostKey(hostKey, (key) => pointerSchema.parse(JSON.parse(decryptTextEnvelope(fs.readFileSync(pointer, "utf8"), key, "active-restore-v1"))));
  const databasePath = path.join(restoreDirectory(originalDatabasePath, parsed.id), "database.sqlite");
  if (!fs.existsSync(databasePath)) throw new BackupError("Activated restore is missing. The original data is preserved; repair the restore pointer before continuing.");
  return { databasePath, masterKey: Buffer.from(parsed.masterKey, "base64url") };
}
export function activateBackupStorage(originalDatabasePath: string, hostKey: Buffer, id: string, masterKey: Buffer): void {
  const pointer = path.join(path.dirname(originalDatabasePath), pointerFile);
  const payload = withHostKey(hostKey, (key) => encryptTextEnvelope(JSON.stringify({ id, masterKey: masterKey.toString("base64url") }), key, "active-restore-v1"));
  const temporary = `${pointer}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, payload, { mode: 0o600, flag: "wx" }); fs.renameSync(temporary, pointer); }
  finally { fs.rmSync(temporary, { force: true }); }
}
export function openBackupDatabase(filename: string, masterKey: Buffer, readonly = true): DatabaseHandle {
  const db = new (loadDatabaseConstructor())(filename, { readonly, fileMustExist: true });
  try {
    db.prepare(`PRAGMA key = ${databaseKeyLiteral(masterKey)}`).run();
    if (db.pragma("quick_check", { simple: true }) !== "ok") throw new BackupError("Backup database integrity check failed.");
    const version = Number(db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").pluck().get());
    if (!Number.isInteger(version) || version < 5 || version > SCHEMA_VERSION) throw new BackupError("Backup schema is not supported by this build.");
    if ((db.pragma("foreign_key_check") as unknown[]).length) throw new BackupError("Backup database has broken references.");
    return db;
  } catch (error) { db.close(); throw error; }
}

/**
 * A backup is previewed and activated before the startup migration runs, so the
 * Agent store's own version has to be checked here too. A file from an older
 * build is fine (startup migrates it); a file that names a newer minimum reader
 * would only fail after it had already been adopted.
 */
export function assertRestorableAgentStore(db: DatabaseHandle): AgentStoreVersionRow | undefined {
  if (!tableExists(db, "agent_store_schema")) {
    const hasAgentTables = Boolean(db.prepare(`
      SELECT 1 FROM sqlite_master
      WHERE type = 'table' AND name LIKE 'agent_%' AND name <> 'agent_store_schema'
      LIMIT 1
    `).get());
    if (hasAgentTables) throw new BackupError("Backup Agent data has no schema version and cannot be restored safely.");
    return undefined;
  }
  const row = versionRow(db);
  if (!row) throw new BackupError("Backup Agent schema version is missing and cannot be restored safely.");
  try {
    assertAgentStoreVersionSupported(row);
  } catch (error) {
    throw new BackupError(error instanceof Error ? error.message : "Backup Agent schema is not supported by this build.");
  }
  return row;
}
export function pauseRestoredWork(db: DatabaseHandle, key: Buffer): void {
  db.transaction(() => {
    // Older versions marked individual attempts failed even when the send task
    // still had retries left. The source may have delivered it after the snapshot.
    const pending = db.prepare(`SELECT submission.id FROM outbound_submissions AS submission
      WHERE submission.status IN ('pending', 'submitting') OR (submission.status = 'failed' AND EXISTS (
        SELECT 1 FROM tasks AS task WHERE task.submission_id = submission.id
          AND task.kind = 'send' AND task.status IN ('pending', 'running')
      ))`).all() as Array<{ id: string }>;
    for (const row of pending) markSubmissionUnknownDelivery(db, key, row.id, "backup_restored", "Restored from a backup. Check the provider Sent folder before creating another send.");
    const now = Date.now();
    db.prepare("UPDATE tasks SET status='cancelled',completed_at=?,updated_at=?,error_code='backup_restored',error_message='Stopped after restoring a backup; review before repeating.' WHERE completed_at IS NULL").run(now, now);
    db.prepare("UPDATE messages SET pending_move_destination=NULL,pending_move_state=NULL").run();
    db.prepare("DELETE FROM auto_reply_queue").run();
    const settings = db.prepare("SELECT auto_reply_config FROM app_settings WHERE id=1").get() as { auto_reply_config: string | null } | undefined;
    if (settings?.auto_reply_config) {
      const value = JSON.parse(settings.auto_reply_config) as Record<string, unknown>;
      db.prepare("UPDATE app_settings SET auto_reply_config=? WHERE id=1").run(JSON.stringify({ ...value, enabled: false }));
    }
    db.prepare("UPDATE filter_rules SET enabled=0").run();
  })();
}
