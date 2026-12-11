import { autoCollectSender } from "./contacts.js";
import type { DatabaseHandle } from "./db.js";
import { serverLog } from "./logging.js";
import type { NewInboxMessage } from "./sync.js";
import { recordVerificationMail, type ReceivedMail } from "./verification-mail-notices.js";

export function observeNewMail(
  db: DatabaseHandle,
  masterKey: Buffer,
  accountEmail: string,
  mail: ReceivedMail,
): NewInboxMessage | null {
  const { accountId, folder, id, subject, from, flags } = mail;
  if (from.address) {
    try {
      autoCollectSender(db, masterKey, from.address, from.name, [accountEmail]);
    } catch (error) {
      serverLog.warn({ accountId }, "Sender auto-collect skipped", error);
    }
  }
  recordVerificationMail(db, mail);
  return (folder.specialUse === "\\Inbox" || folder.path.toUpperCase() === "INBOX") && !flags.includes("\\Seen")
    ? { id, accountId, subject, fromName: from.name, fromAddress: from.address }
    : null;
}
