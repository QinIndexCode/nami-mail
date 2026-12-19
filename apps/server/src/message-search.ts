import type { DatabaseHandle } from "./db.js";
import { messagePayloadForRow, type MessagePayload, type MessageStorageRow } from "./message-storage.js";

export const MESSAGE_FTS_TABLE = "messages_fts";
const MESSAGE_FTS_MIGRATION_ID = "message-fts-v2";
// Column names introduced by the v2 schema. Older tables (built by the v1 build
// that only indexed subject/sender/body) are upgraded by recreating the table
// with the full schema (FTS5 cannot ALTER ADD COLUMN on a virtual table), then
// re-indexing every row.
const FTS_V2_EXTRA_COLUMNS = ["to", "cc", "attachment"] as const;

/**
 * Canonical DDL for the search table. Defined here so a migration that must
 * rebuild the table recreates it with the exact same schema a fresh install
 * uses; db.ts reuses it inside the startup schema block.
 */
export const MESSAGE_FTS_SCHEMA_SQL =
  `CREATE VIRTUAL TABLE IF NOT EXISTS ${MESSAGE_FTS_TABLE} USING fts5(subject, from_name, from_address, "to", "cc", attachment, body, message_id UNINDEXED, tokenize = 'trigram');`;

/**
 * The payload the FTS mirror needs. Only the four text columns every search
 * relies on are required: `ftsTextForPayload` treats missing recipients and
 * attachments as empty, and sync indexes a message as soon as its text is
 * decrypted, which is before attachments are parsed.
 */
export type FtsPayload = Pick<MessagePayload, "subject" | "fromName" | "fromAddress" | "textBody">
  & Partial<Pick<MessagePayload, "to" | "cc" | "attachments">>;

/**
 * Text fields mirrored from the decrypted message payload. They intentionally
 * mirror the historical substring semantics over subject, sender, and body, and
 * additionally index recipient addresses/names and attachment filenames so a
 * search can locate "who was mailed at X" or "message with the report.pdf".
 */
export function ftsTextForPayload(payload: FtsPayload): {
  subject: string;
  fromName: string;
  fromAddress: string;
  to: string;
  cc: string;
  attachment: string;
  body: string;
} {
  const addressText = (addresses: Array<{ name?: string; address: string }> | null | undefined): string =>
    (addresses ?? []).map((entry) => `${entry.name ?? ""} ${entry.address ?? ""}`.trim()).filter(Boolean).join(" ");
  const attachmentText = (attachments: Array<{ filename?: string }> | null | undefined): string =>
    (attachments ?? []).map((entry) => entry.filename ?? "").filter(Boolean).join(" ");
  return {
    subject: payload.subject,
    fromName: payload.fromName,
    fromAddress: payload.fromAddress,
    to: addressText(payload.to),
    cc: addressText(payload.cc),
    attachment: attachmentText(payload.attachments),
    body: payload.textBody,
  };
}

/** Escapes LIKE wildcards so a user query is matched literally. */
export function ftsLikeEscape(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * Builds the LIKE pattern for one literal substring search, in one of three
 * states. Each state is pinned by a measurement on this machine's real mailbox
 * (3 421 messages, SQLite 3.53.4); the previous always-ESCAPE spelling was the
 * slowest of the three.
 *
 * - Wildcard (or the escape character) present: escape it and bind ESCAPE,
 *   otherwise `%` and `_` keep their LIKE meaning and `\` is misread.
 * - No wildcard, 3+ characters: a bare `%value%` with **no** ESCAPE, so the
 *   trigram tokenizer answers it from the index (`INDEX 0:L*`). Binding ESCAPE
 *   disables that optimization outright: measured 172ms -> 7.6ms for a
 *   seven-character ASCII query.
 * - No wildcard, below the trigram floor (1-2 characters): a bare pattern but
 *   with ESCAPE. Without it the planner splits the four OR-ed columns into
 *   four independent full scans (`MULTI-INDEX OR`); measured 238ms -> 921ms
 *   for a two-character Chinese query (245ms -> 723ms for one character).
 *
 * The character count is code points, not UTF-16 units: the trigram floor is
 * three Unicode characters, which a surrogate pair must count as one.
 */
export function ftsLikePattern(value: string): { pattern: string; escape: boolean } {
  if (/[\\%_]/.test(value)) return { pattern: `%${ftsLikeEscape(value)}%`, escape: true };
  return { pattern: `%${value}%`, escape: [...value].length < 3 };
}

/** The ` ESCAPE '\'` suffix a LIKE needs when `ftsLikePattern` asks for one. */
export function ftsLikeEscapeSuffix(escape: boolean): string {
  return escape ? " ESCAPE '\\'" : "";
}

// List pages, their batch selections and the agent's short-query fallback
// must search the same columns. Only these fixed identifiers enter the SQL.
const searchColumns = ["subject", "from_name", "from_address", "to", "cc", "attachment", "body"] as const;

export function ftsSubstringFilter(value: string): { sql: string; params: string[] } {
  const { pattern, escape } = ftsLikePattern(value);
  const suffix = ftsLikeEscapeSuffix(escape);
  return {
    sql: `(${searchColumns.map((column) => `fts."${column}" LIKE ?${suffix}`).join(" OR ")})`,
    params: searchColumns.map(() => pattern),
  };
}

/**
 * The one FTS-driven FROM clause. The match is the narrow side, so it must
 * drive: CROSS JOIN pins that order. Left alone, SQLite can walk `messages`
 * (in sort order) and re-run the entire FTS scan once per candidate, costing
 * O(messages x fts_rows) instead of O(fts_rows). Measured on 4 000 rows at
 * 2% / 15% / 50% / 100% match density: 33 925->37ms, 4 351->56ms,
 * 943->93ms, 234->164ms; the returned id sequence is unchanged.
 *
 * Shared by the user list search and the Agent search so a plan fix lands in
 * one place. MATCH's left operand must still be the table name, not `fts`.
 */
export const MESSAGE_FTS_CROSS_JOIN = `FROM ${MESSAGE_FTS_TABLE} fts CROSS JOIN messages m ON m.id = fts.message_id`;

const deleteStatement = (db: DatabaseHandle) => db.prepare(`DELETE FROM ${MESSAGE_FTS_TABLE} WHERE message_id = ?`);
const insertStatement = (db: DatabaseHandle) => db.prepare(`
  INSERT INTO ${MESSAGE_FTS_TABLE} (message_id, subject, from_name, from_address, "to", "cc", "attachment", body)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);

/** Adds the v2 columns to an older FTS table by recreating it with the full
 * schema, since FTS5 virtual tables cannot be altered in place. Columns are
 * read via PRAGMA table_info (which works on FTS5), so an untouched fresh table
 * is a no-op. Returns true when the table was rebuilt for re-indexing. */
export function ensureFtsSchemaColumns(db: DatabaseHandle): boolean {
  const columns = db.prepare(`PRAGMA table_info(${MESSAGE_FTS_TABLE})`).all() as Array<{ name: string }>;
  const existing = new Set(columns.map((column) => column.name));
  const missing = FTS_V2_EXTRA_COLUMNS.some((column) => !existing.has(column));
  if (!missing) return false;
  db.exec(`DROP TABLE IF EXISTS ${MESSAGE_FTS_TABLE}`);
  db.exec(MESSAGE_FTS_SCHEMA_SQL);
  return true;
}

/** Deletes then re-inserts the index row so re-synced payload text stays current. */
export function indexMessageFts(db: DatabaseHandle, messageId: string, payload: FtsPayload): void {
  const text = ftsTextForPayload(payload);
  db.transaction(() => {
    deleteStatement(db).run(messageId);
    insertStatement(db).run(messageId, text.subject, text.fromName, text.fromAddress, text.to, text.cc, text.attachment, text.body);
  })();
}

export function deleteMessageFts(db: DatabaseHandle, messageId: string): void {
  deleteStatement(db).run(messageId);
}

/**
 * Raw index row count, for assertions about what a rebuild wrote. Not the
 * drift comparison — that one needs distinct ids (see `messageFtsDrift`).
 */
export function ftsIndexedMessageCount(db: DatabaseHandle): number {
  return Number((db.prepare(`SELECT COUNT(*) AS count FROM ${MESSAGE_FTS_TABLE}`).get() as { count: number }).count);
}

/**
 * The two numbers a drift report is made of. `indexed` is what the index can
 * answer for; `rows` is how many index rows there are, so `rows > indexed`
 * means some message is indexed more than once and `indexed < messages` means
 * at least one message is not indexed at all.
 */
export type MessageFtsDrift = {
  messages: number;
  indexed: number;
  rows: number;
};

/**
 * Compares the index with the message table. Every write path is supposed to
 * keep them equal inside the same transaction, so a gap means one of them
 * skipped `indexMessageFts` — those messages are then invisible to search with
 * nothing in the logs to say so.
 *
 * Two ways the counts can disagree, reported separately because they fail
 * differently:
 * - `indexed < messages`: messages with no index row, invisible to search.
 * - `rows > indexed`: one message indexed more than once, which duplicates it
 *   in every result list (measured: inserting a second row for `m1` turns
 *   `[m1, m2]` into `[m1, m1, m2]`). A raw row count happens to *catch* this
 *   case by accident; comparing distinct ids is what keeps it from being
 *   confused with a genuine gap.
 *
 * Only counts, so an index row whose text predates the message's current
 * payload has a matching count and passes: stale content is not detectable
 * here. Cost is not negligible either — `COUNT(DISTINCT message_id)` measured
 * at ~2.6ms over 3,499 rows and ~37.5ms over 20,000, growing linearly with the
 * mailbox — which is why the caller runs it 30s after boot rather than inside
 * `buildApp`.
 *
 * Orphan rows whose `message_id` is NULL are excluded from `rows` (COUNT of a
 * column skips NULLs) and therefore never reported: they cannot join a message,
 * so they can only inflate a count, never answer a search. Cleaning them up is
 * the rebuild's job, not this check's.
 *
 * Rows whose payload cannot be decrypted are skipped by the rebuild, so a
 * damaged mailbox can keep a gap that no rebuild closes. The caller reports
 * that gap — the point of the check is to stop divergence from being silent,
 * not to promise parity the payloads cannot provide.
 */
export function messageFtsDrift(db: DatabaseHandle): MessageFtsDrift | undefined {
  const messages = Number((db.prepare("SELECT COUNT(*) AS count FROM messages").get() as { count: number }).count);
  const counts = db.prepare(
    `SELECT COUNT(DISTINCT message_id) AS indexed, COUNT(message_id) AS rows FROM ${MESSAGE_FTS_TABLE}`,
  ).get() as { indexed: number; rows: number };
  const indexed = Number(counts.indexed);
  const rows = Number(counts.rows);
  return messages === indexed && rows === indexed ? undefined : { messages, indexed, rows };
}

/**
 * One page of rows read by the rebuild, so peak memory is one page of
 * ciphertext instead of the whole mailbox — the same reason
 * `message-storage.ts`'s `VERIFICATION_PAGE_SIZE` paginates its decryptability
 * proof (~115MB for 2400 x 48KB rows before it was paged).
 *
 * The cursor is `messages.rowid`, the physical insertion order: it is the only
 * keyset that needs no sort, and changing it changes the FTS `rowid` values the
 * rebuild writes but never a search result, because matches join on
 * `message_id`. `ORDER BY created_at, id` would need a composite cursor and a
 * sort per page on a column pair with no index.
 */
const FTS_REBUILD_PAGE_SIZE = 200;

/**
 * Upper bound on the ids a rebuild reports back. A mailbox whose payloads are
 * all unreadable must not turn the caller's log line into the whole mailbox.
 */
const MAX_REPORTED_SKIPPED_IDS = 50;

/**
 * Rebuilds the search index for every message, paged by `rowid`, in one
 * transaction: the DELETE and every page's inserts commit together, so a
 * failure part-way leaves the previous index intact.
 *
 * Only rows whose payload cannot be decrypted are skipped (they were never
 * readable for search either). The skipped ids are returned rather than logged
 * here — this module holds no logger — so the caller owns the diagnostic line
 * and can report the divergence instead of the rows disappearing silently.
 */
export function rebuildMessageFtsIndex(
  db: DatabaseHandle,
  masterKey: Buffer,
): { indexed: number; skipped: string[] } {
  // `rowid` must be selected explicitly: `SELECT *` does not include the hidden
  // rowid, and a missing cursor would silently stop the rebuild after page one.
  const page = db.prepare("SELECT rowid, * FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?");
  const skipped: string[] = [];
  let indexed = 0;
  db.transaction(() => {
    db.prepare(`DELETE FROM ${MESSAGE_FTS_TABLE}`).run();
    const index = insertStatement(db);
    let cursor = 0;
    for (;;) {
      const rows = page.all(cursor, FTS_REBUILD_PAGE_SIZE) as Array<MessageStorageRow & { rowid: number }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        let payload: MessagePayload;
        try {
          payload = messagePayloadForRow(row, masterKey);
        } catch {
          // Unreadable payloads cannot be indexed or searched; the id is
          // reported so the caller can count the divergence.
          if (skipped.length < MAX_REPORTED_SKIPPED_IDS) skipped.push(row.id);
          continue;
        }
        const text = ftsTextForPayload(payload);
        index.run(row.id, text.subject, text.fromName, text.fromAddress, text.to, text.cc, text.attachment, text.body);
        indexed += 1;
      }
      cursor = rows[rows.length - 1]!.rowid;
      if (rows.length < FTS_REBUILD_PAGE_SIZE) break;
    }
  })();
  return { indexed, skipped };
}

/**
 * One-time migration entry: after legacy payloads were encrypted
 * (`migrateMessageStorage`), build the FTS index for all rows. The marker
 * prevents a full decrypt-and-index pass on every startup; incremental writes
 * are maintained from the sync and draft paths. When the index was built by an
 * older schema, the v2 columns are added in place before the full rebuild, so
 * recipient and attachment searches work for pre-existing mail too.
 *
 * The marker means "the index has been built", not "every row was indexed": a
 * row whose payload cannot be decrypted is still skipped. Those ids travel back
 * to the caller with the count so the marker never hides them.
 */
export function ensureMessageFtsIndex(
  db: DatabaseHandle,
  masterKey: Buffer,
): { indexed: number; skipped: string[]; rebuilt: boolean } {
  ensureFtsSchemaColumns(db);
  const marker = db.prepare("SELECT 1 FROM data_migrations WHERE id = ?").get(MESSAGE_FTS_MIGRATION_ID);
  if (marker) return { indexed: 0, skipped: [], rebuilt: false };
  const result = rebuildMessageFtsIndex(db, masterKey);
  db.prepare(`
    INSERT INTO data_migrations (id, completed_at) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET completed_at = excluded.completed_at
  `).run(MESSAGE_FTS_MIGRATION_ID, new Date().toISOString());
  return { indexed: result.indexed, skipped: result.skipped, rebuilt: true };
}
