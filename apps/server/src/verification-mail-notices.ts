import { isJunkMailbox, MAX_VERIFICATION_CODE_SCAN_LENGTH, verificationMailHint, type VerificationMailNotice } from "@nami/agent-contracts";
import { preparedStatement, type DatabaseHandle } from "./db.js";
import type { ServerEventBus } from "./events.js";
import { redactUrls } from "./message-links.js";
import type { MessageStorageRow } from "./message-storage.js";
import { verificationHtmlText } from "./sync-message-text.js";

const noticeLifetimeMs = 10 * 60_000;
const noticeLimit = 24;
const nonIncomingSpecialUses = new Set(["\\Sent", "\\Draft", "\\Drafts", "\\Trash", "\\Flagged", "\\Important"]);

export type ReceivedMail = {
  id: string;
  uid: number;
  uidValidity: string | undefined;
  accountId: string;
  providerIdentity: string;
  folder: { path: string; specialUse?: string | null };
  allMailArchived: number | null;
  receivedAt: Date | string;
  subject: string;
  from: { name: string; address: string };
  text: string;
  html: string;
  flags: readonly string[];
};

// The short-lived feed bridges renderer startup and SSE reconnects without
// storing another copy of the code on disk or sending it in an event frame.
type RecentVerificationMail = Omit<VerificationMailNotice, "junk">;
const feeds = new WeakMap<DatabaseHandle, Map<string, RecentVerificationMail>>();
const eventBuses = new WeakMap<DatabaseHandle, ServerEventBus>();

export function bindVerificationMailEvents(db: DatabaseHandle, bus: ServerEventBus): () => void {
  eventBuses.set(db, bus);
  return () => { if (eventBuses.get(db) === bus) eventBuses.delete(db); };
}

function prune(feed: Map<string, RecentVerificationMail>, now: number): void {
  for (const [key, notice] of feed) {
    if (notice.expiresAt <= now) feed.delete(key);
  }
}

export function recordVerificationMail(db: DatabaseHandle, mail: ReceivedMail): void {
  const now = Date.now();
  const receivedAt = new Date(mail.receivedAt).getTime();
  if (!Number.isFinite(receivedAt) || receivedAt <= now - noticeLifetimeMs) return;
  if (nonIncomingSpecialUses.has(mail.folder.specialUse ?? "") || mail.flags.includes("\\Draft") || mail.flags.includes("\\Deleted")) return;
  // Gmail's All Mail copy exposes labels in the existing sync pass. Its
  // Inbox/Junk/etc. folder will contribute the canonical notice instead.
  if (mail.folder.specialUse === "\\All" && mail.allMailArchived === 0) return;

  const key = `${mail.accountId}\0${mail.providerIdentity}`;
  const row = preparedStatement(db, "SELECT created_at FROM messages WHERE id = ? AND account_id = ? AND mailbox = ? AND uid = ?")
    .get(mail.id, mail.accountId, mail.folder.path, mail.uid) as { created_at: string } | undefined;
  if (!row) return;
  const uidValidity = mail.uidValidity ?? null;
  let feed = feeds.get(db);
  if (feed) {
    prune(feed, now);
    const existing = feed.get(key);
    if (existing && (existing.messageId !== mail.id || (existing.uidValidity === uidValidity && existing.incarnation === row.created_at))) return;
  }
  const subject = redactUrls(mail.subject);
  const html = mail.html ? verificationHtmlText(mail.html.slice(0, MAX_VERIFICATION_CODE_SCAN_LENGTH)) : undefined;
  // Mailparser can flatten a quoted HTML block into apparent plain-text prose.
  // When the HTML identifies those quote boundaries, use its unquoted text.
  const hint = verificationMailHint({
    subject,
    body: html?.hasQuotes ? undefined : redactUrls(mail.text.slice(0, MAX_VERIFICATION_CODE_SCAN_LENGTH)),
    alternateBody: html ? redactUrls(html.text.slice(0, MAX_VERIFICATION_CODE_SCAN_LENGTH)) : undefined,
  });
  if (!hint) return;
  if (!feed) {
    feed = new Map();
    feeds.set(db, feed);
  }
  feed.delete(key);
  feed.set(key, {
    ...hint,
    messageId: mail.id,
    mailbox: mail.folder.path,
    uid: mail.uid,
    uidValidity,
    incarnation: row.created_at,
    subject: subject.slice(0, 320),
    fromName: mail.from.name,
    fromAddress: mail.from.address,
    expiresAt: Math.min(receivedAt, now) + noticeLifetimeMs,
  });
  const oldest = feed.keys().next().value;
  if (feed.size > noticeLimit && oldest !== undefined) feed.delete(oldest);
  eventBuses.get(db)?.emit({ type: "mail.verification.changed", payload: {} });
}

export function readVerificationMailNotices(db: DatabaseHandle): VerificationMailNotice[] {
  const feed = feeds.get(db);
  if (!feed?.size) return [];
  prune(feed, Date.now());
  const findMessage = preparedStatement(db, `
    SELECT m.mailbox, m.uid, m.created_at, f.special_use, f.uid_validity
    FROM messages m LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.mailbox
    WHERE m.id = ?
  `);
  const notices: VerificationMailNotice[] = [];
  for (const notice of feed.values()) {
    const folder = findMessage.get(notice.messageId) as { mailbox: string; uid: number; created_at: string; special_use: string | null; uid_validity: string | null } | undefined;
    if (folder?.mailbox === notice.mailbox && folder.uid === notice.uid && folder.created_at === notice.incarnation
      && (notice.uidValidity === null || folder.uid_validity === notice.uidValidity)) {
      notices.push({ ...notice, junk: isJunkMailbox(folder.mailbox, folder.special_use) });
    }
  }
  return notices;
}

export function isCurrentVerificationMailNotice(
  db: DatabaseHandle,
  row: MessageStorageRow,
  identity: { noticeMailbox?: string; noticeUid?: string; noticeUidValidity?: string; noticeIncarnation?: string },
): boolean {
  const uid = Number(identity.noticeUid);
  if (identity.noticeMailbox !== row.mailbox || !Number.isSafeInteger(uid) || uid !== row.uid
    || !identity.noticeIncarnation || identity.noticeIncarnation !== row.created_at) return false;
  if (identity.noticeUidValidity === undefined) return true;
  const generation = preparedStatement(db, "SELECT uid_validity FROM folders WHERE account_id = ? AND path = ?")
    .get(row.account_id, row.mailbox) as { uid_validity: string | null } | undefined;
  return generation?.uid_validity === identity.noticeUidValidity;
}
