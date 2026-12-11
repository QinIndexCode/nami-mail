/**
 * Boots a throwaway Nami Mail server for the real-chain e2e run.
 *
 * The default e2e specs all drive the demo shell (`/?demo=1`), which never
 * issues a real request: `isDemo` short-circuits every load in App.tsx and
 * swaps in fixture data. That leaves the whole
 * `renderer -> vite proxy -> Fastify -> SQLite` path without browser-level
 * coverage, where contract drift, error-code mapping and token/host handling
 * would only surface in a packaged desktop run.
 *
 * This script seeds a tiny database with the real server modules (so the schema
 * and the encryption are genuine, not mocked) and then runs the server against
 * it on a dedicated port and data directory. Isolation matters: during
 * development 3187 is usually the developer's own mailbox, and a test must
 * never read or mutate real local data.
 *
 * Usage:
 *   node scripts/e2e-real/serve-fixture.mjs [--port 3199] [--count 6] [--dir data/e2e-real]
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}

const port = String(arg("--port", "3199"));
const count = String(arg("--count", "6"));
const dataDir = path.resolve(projectRoot, arg("--dir", "data/e2e-real"));
const serverEntry = path.join(projectRoot, "apps", "server", "dist", "runtime.js");
Object.assign(process.env, {
  DATABASE_PATH: path.join(dataDir, "nami-mail.db"),
  MASTER_KEY_PATH: path.join(dataDir, "master.key"),
  HOST: "127.0.0.1",
  PORT: port,
});

// The seed reuses apps/server/dist modules, so a stale build would quietly
// produce a fixture the current source cannot read.
if (!fs.existsSync(serverEntry)) {
  console.error("[e2e-real] apps/server/dist/runtime.js is missing — run: npm run build --workspace @nami/server");
  process.exit(1);
}

const accountId = "stress-account";
const TRACKING_HTML = '<p>发票与报销单跟进</p><img src="https://tracker.invalid/pixel.png" width="1" height="1"><p>附件中的文档请在本周五前完成评审。</p>';
const bodyOnlySearchTerm = "body-only-attachment-match";
const visibleAttachment = {
  partId: "2",
  filename: "report.pdf",
  contentType: "application/pdf",
  size: 256,
  related: false,
  disposition: "attachment",
};

async function addRealChainMessages(dir) {
  const { openDatabase } = await import(pathToFileURL(path.join(projectRoot, "apps", "server", "dist", "db.js")).href);
  const { loadOrCreateMasterKey } = await import(pathToFileURL(path.join(projectRoot, "apps", "server", "dist", "crypto.js")).href);
  const { ensureDatabaseEncrypted } = await import(pathToFileURL(path.join(projectRoot, "apps", "server", "dist", "database-encryption.js")).href);
  const { encryptMessagePayload } = await import(pathToFileURL(path.join(projectRoot, "apps", "server", "dist", "message-storage.js")).href);
  const { rebuildMessageFtsIndex } = await import(pathToFileURL(path.join(projectRoot, "apps", "server", "dist", "message-search.js")).href);
  const { attachmentKindsJson, visibleAttachments } = await import("@nami/agent-contracts");

  const masterKeyPath = path.join(dir, "master.key");
  const databasePath = path.join(dir, "nami-mail.db");
  // Same order as the runtime: the seed seals the file, so this second open
  // needs the key before it can read a single page.
  const masterKey = loadOrCreateMasterKey(masterKeyPath);
  ensureDatabaseEncrypted(databasePath, masterKey);
  const db = openDatabase(databasePath, { encryptionKey: masterKey });
  try {
    // Leave the plaintext body and attachment columns empty so the reader has
    // to use the encrypted payload. The list filters use the derived metadata.
    const insert = db.prepare(`
      INSERT INTO messages (
        id, account_id, mailbox, uid, remote_id_lookup, subject,
        from_name, from_address, to_json, cc_json, in_reply_to, references_json,
        sent_at, snippet, text_body, html_body, flags_json,
        has_attachments, attachments_json, attachment_kinds_json,
        payload_metadata_ready, encrypted_payload, payload_version,
        size, snoozed_until, created_at
      ) VALUES (@id, @accountId, 'INBOX', @uid, @remoteId, @subject,
        @fromName, @fromAddress, '[]', NULL, NULL, NULL, @sentAt, @snippet,
        '', '', @flags, @hasAttachments, NULL, @attachmentKinds, 1,
        @encryptedPayload, 1, 1024, NULL, @sentAt)
    `);
    function insertMessage({ id, uid, sentAt, subject, textBody, snippet = textBody, htmlBody = "", attachments = null, flags = [] }) {
      const payload = {
        messageId: `${id}@e2e.example.test`,
        subject,
        fromName: "陈明",
        fromAddress: "ming.chen@example.test",
        to: [],
        cc: null,
        inReplyTo: null,
        references: null,
        snippet,
        textBody,
        htmlBody,
        attachments,
      };
      const visible = visibleAttachments(attachments ?? []);
      insert.run({
        id,
        accountId,
        uid,
        remoteId: `${id}@imap.example.test`,
        subject,
        fromName: payload.fromName,
        fromAddress: payload.fromAddress,
        sentAt,
        snippet: payload.snippet,
        flags: JSON.stringify(flags),
        hasAttachments: visible.length ? 1 : 0,
        attachmentKinds: attachmentKindsJson(visible),
        encryptedPayload: encryptMessagePayload(masterKey, id, accountId, payload),
      });
    }

    const now = Date.now();
    db.transaction(() => {
      db.prepare("INSERT OR REPLACE INTO folders (account_id, path, name, special_use, uid_validity) VALUES (?, 'INBOX', 'Inbox', '\\Inbox', '1')").run(accountId);
      db.prepare("UPDATE folders SET uid_validity = '1' WHERE account_id = ? AND special_use = '\\Trash'").run(accountId);
      insertMessage({
        id: "e2e-tracking-pixel",
        uid: 9001,
        sentAt: new Date(now).toISOString(),
        subject: "含远程图片的邮件",
        textBody: "发票与报销单跟进",
        htmlBody: TRACKING_HTML,
        flags: ["\\Seen"],
      });
      // 102 attachment messages cross the renderer's 100-row page boundary.
      for (let index = 1; index <= 102; index += 1) {
        insertMessage({
          id: `e2e-attachment-${index}`,
          uid: 9100 + index,
          sentAt: new Date(now - index * 1000).toISOString(),
          subject: `附件筛选样本 #${index}`,
          textBody: index === 1 ? `${"正文。".repeat(1_400)}\n${bodyOnlySearchTerm}` : "附件筛选测试邮件",
          snippet: "附件筛选测试邮件",
          attachments: [visibleAttachment],
        });
      }
      insertMessage({
        id: "e2e-inline-image",
        uid: 9300,
        sentAt: new Date(now - 103_000).toISOString(),
        subject: "仅含正文内嵌图片的邮件",
        textBody: `图像是正文的一部分\n${bodyOnlySearchTerm}`,
        snippet: "图像是正文的一部分",
        attachments: [{
          partId: "2",
          filename: "logo.png",
          contentType: "image/png",
          size: 256,
          related: true,
          disposition: "inline",
        }],
      });
    })();
    // Direct fixture inserts bypass sync indexing, and reseeding keeps the migration markers.
    rebuildMessageFtsIndex(db, masterKey);
  } finally {
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();
    masterKey.fill(0);
  }
}

const seeded = spawnSync(process.execPath, [
  path.join(projectRoot, "scripts", "ui-stress", "seed-data.mjs"),
  "--count", count,
  "--dir", dataDir,
], { cwd: projectRoot, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });

if (seeded.status !== 0) {
  console.error("[e2e-real] seeding failed");
  process.exit(seeded.status ?? 1);
}

// Extend the plain-text stress seed with encrypted HTML and attachment payloads.
await addRealChainMessages(dataDir);

// Keep the real task runner and SQLite writes while supplying a local COPYUID receipt.
const providers = {
  createImapSession: () => ({
    usable: true,
    capabilities: new Map(),
    mailbox: { uidValidity: 1n },
    connect: async () => {},
    logout: async () => {},
    close: () => {},
    list: async () => [],
    getMailboxLock: async () => ({ release() {} }),
    messageFlagsAdd: async () => true,
    messageFlagsRemove: async () => true,
    messageMove: async (uids) => ({ uidValidity: 1n, uidMap: new Map([uids].flat().map((uid) => [uid, uid + 100_000])) }),
  }),
  createSmtpTransport: () => { throw new Error("The real-chain fixture does not send mail."); },
};

process.chdir(path.join(projectRoot, "apps", "server"));
const { startServer } = await import(pathToFileURL(serverEntry).href);
const server = await startServer({ providers });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { void server.close().then(() => process.exit(0)); });
}
