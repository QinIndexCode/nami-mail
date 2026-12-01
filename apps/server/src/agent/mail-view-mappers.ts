import type { z } from "zod";
import {
  externalMailReadBounds,
  type externalMailDraftOutputSchema,
  type ExternalMailAccountOutput,
  type ExternalMailAttachmentOutput,
  type ExternalMailContactOutput,
  type ExternalMailFolderOutput,
  type ExternalMailMessageDetailOutput,
  type ExternalMailMessageMetadataOutput,
} from "@nami/agent-contracts";
import { clipped } from "./agent-shared.js";
import type {
  DraftView,
  MailAccountView,
  MailAttachmentView,
  MailFolderView,
  MailMessageDetail,
  MailMessageView,
} from "./mail-application-service.js";

/**
 * View → external DTO mapping for the mail tools. Kept out of mail-tools.ts
 * (which is under a line-count ratchet) because every tool shares the same
 * truncation bounds and the same recipient/contact shape.
 */

const MAX_BODY_CHARACTERS = externalMailReadBounds.bodyCharacters;
const MAX_SNIPPET_CHARACTERS = externalMailReadBounds.snippetCharacters;
const MAX_MAILBOX_CHARACTERS = externalMailReadBounds.mailboxCharacters;
const MAX_SUBJECT_CHARACTERS = externalMailReadBounds.subjectCharacters;
const MAX_RECIPIENTS = externalMailReadBounds.recipientResults;
const MAX_TOTAL_RECIPIENTS = externalMailReadBounds.totalRecipients;

export function contact(value: { name: string; address: string }): ExternalMailContactOutput {
  return { name: clipped(value.name, 256), address: clipped(value.address, 320).trim() };
}

export function account(value: MailAccountView): ExternalMailAccountOutput {
  return {
    id: value.id,
    email: clipped(value.email, 320).trim(),
    provider: clipped(value.provider, 128).trim(),
    displayName: clipped(value.displayName, 256),
    status: clipped(value.status, 128).trim(),
    lastSyncedAt: value.lastSyncedAt === null ? null : clipped(value.lastSyncedAt, 64),
  };
}

export function folder(value: MailFolderView): ExternalMailFolderOutput {
  return {
    accountId: value.accountId,
    path: clipped(value.path, MAX_MAILBOX_CHARACTERS).trim(),
    name: clipped(value.name, 256).trim(),
    specialUse: value.specialUse === null ? null : clipped(value.specialUse, 128),
    total: Math.max(0, Math.floor(value.total)),
    unseen: Math.max(0, Math.floor(value.unseen)),
  };
}

export function messageMetadata(value: MailMessageView): ExternalMailMessageMetadataOutput {
  return {
    id: value.id,
    accountId: value.accountId,
    mailbox: clipped(value.mailbox, MAX_MAILBOX_CHARACTERS).trim(),
    threadId: value.threadId === null ? null : clipped(value.threadId, 1_024).trim(),
    subject: clipped(value.subject, MAX_SUBJECT_CHARACTERS),
    from: contact(value.from),
    sentAt: value.sentAt === null ? null : clipped(value.sentAt, 64),
    snippet: clipped(value.snippet, MAX_SNIPPET_CHARACTERS),
    flags: value.flags.slice(0, 64).map((flag) => clipped(flag, 128)),
    hasAttachments: value.hasAttachments,
  };
}

export function messageDetail(value: MailMessageDetail): ExternalMailMessageDetailOutput {
  const to = value.to.slice(0, MAX_RECIPIENTS).map(contact);
  const cc = value.cc.slice(0, Math.min(MAX_RECIPIENTS, MAX_TOTAL_RECIPIENTS - to.length)).map(contact);
  return {
    ...messageMetadata(value),
    to,
    cc,
    text: clipped(value.textBody, MAX_BODY_CHARACTERS),
    bodyTruncated: value.textBody.length > MAX_BODY_CHARACTERS,
  };
}

export function attachment(value: MailAttachmentView): ExternalMailAttachmentOutput {
  return {
    partId: clipped(value.partId, 256).trim(),
    filename: clipped(value.filename, 512),
    contentType: clipped(value.contentType, 256).trim(),
    size: Math.max(0, Math.floor(value.size)),
    disposition: value.disposition,
  };
}

export function draft(value: DraftView): z.infer<typeof externalMailDraftOutputSchema> {
  return {
    id: value.id,
    accountId: value.accountId,
    subject: clipped(value.subject, MAX_SUBJECT_CHARACTERS),
    recipients: value.recipients.slice(0, MAX_TOTAL_RECIPIENTS).map(contact),
    updatedAt: clipped(value.updatedAt, 64),
  };
}
