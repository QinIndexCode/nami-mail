/**
 * Zod validation schemas for all API endpoints, extracted from app.ts.
 *
 * This module contains every request/body/query schema used by the route
 * handlers. It has no runtime dependencies beyond `zod` and the shared
 * constant imports from settings/attachment-kind/localization.
 */
import { z } from "zod";
import {
  agentMemoryKindSchema,
  agentProviderKindSchema,
  appSettingsPatchSchema,
  modelInputModalitiesSchema,
  reasoningEffortSchema,
} from "@nami/agent-contracts";
import { ATTACHMENT_KINDS, type AttachmentKind } from "./attachment-kind.js";
import { supportedLocale } from "./localization.js";
import { SIWC_RESOURCE } from "./agent/siwc/oauth.js";

export const credentialsSchema = z.object({
  email: z.email().transform((value) => value.trim().toLowerCase()),
  password: z.string().min(1).max(512),
});

export const accountDiscoverySchema = z.object({
  email: z.email().transform((value) => value.trim().toLowerCase()),
}).strict();

export const emptyBodySchema = z.object({}).strict();

export const mailHostSchema = z.string().trim().toLowerCase().min(1).max(253)
  .regex(/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i, "服务器地址必须是有效的主机名。")
  .refine((host) => !host.includes(".."), "服务器地址不能包含连续的点。");

export const mailEndpointSchema = z.object({
  host: mailHostSchema,
  port: z.number().int().min(1).max(65535),
  transport: z.enum(["tls", "starttls"]),
}).strict();

export const manualAccountSchema = z.object({
  email: z.email().transform((value) => value.trim().toLowerCase()),
  password: z.string().min(1).max(512),
  imap: mailEndpointSchema,
  smtp: mailEndpointSchema,
  imapUsername: z.string().trim().min(1).max(320).optional(),
  smtpUsername: z.string().trim().min(1).max(320).optional(),
  /** Provider the user is manually configuring (keeps preset identity instead of falling back to "custom"). */
  providerId: z.string().trim().min(1).max(128).optional(),
}).strict();

export const accountSignaturePatchSchema = z.object({
  signature: z.string().max(2000),
}).strict();

export const accountDisplayNamePatchSchema = z.object({
  displayName: z.string().trim().max(64).transform((value) => value || null).nullable(),
}).strict();

export const messageIdHeaderSchema = z.string().trim().regex(/^<[^<>\r\n]{1,998}>$/, "邮件引用标识无效。");
export const messageReferencesSchema = z.array(messageIdHeaderSchema).max(50)
  .refine((values) => new Set(values).size === values.length, { message: "邮件引用不能重复。" })
  .optional();

export const sendSchema = z.object({
  accountId: z.string().min(1),
  to: z.array(z.email()).max(50),
  cc: z.array(z.email()).max(50).optional(),
  bcc: z.array(z.email()).max(50).optional(),
  inReplyTo: messageIdHeaderSchema.optional(),
  references: messageReferencesSchema,
  subject: z.string().max(998).default(""),
  text: z.string().max(2_000_000).default(""),
  html: z.string().max(2_000_000).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, "发送请求标识无效。").optional(),
  discardDraftId: z.string().min(1).max(128).optional(),
  sendAt: z.string().datetime({ offset: true }).optional(),
  attachmentTokens: z.array(z.string().regex(/^out_[0-9a-f-]{36}$/)).max(10).default([])
    .refine((tokens) => new Set(tokens).size === tokens.length, { message: "附件不能重复添加。" }),
}).strict().refine((value) => value.to.length + (value.cc?.length ?? 0) + (value.bcc?.length ?? 0) > 0, "至少需要一个收件人。");

export const draftSchema = z.object({
  accountId: z.string().min(1),
  to: z.array(z.email()).max(50).default([]),
  cc: z.array(z.email()).max(50).optional(),
  bcc: z.array(z.email()).max(50).optional(),
  inReplyTo: messageIdHeaderSchema.optional(),
  references: messageReferencesSchema,
  subject: z.string().max(998).default(""),
  text: z.string().max(2_000_000).default(""),
  replaceDraftId: z.string().min(1).max(128).optional(),
  attachmentTokens: z.array(z.string().regex(/^out_[0-9a-f-]{36}$/)).max(10).default([])
    .refine((tokens) => new Set(tokens).size === tokens.length, { message: "附件不能重复添加。" }),
}).strict();

export const outboundAttachmentUploadQuerySchema = z.object({
  accountId: z.string().min(1).max(128),
}).strict();

export const outboundAttachmentDiscardSchema = z.object({
  accountId: z.string().min(1).max(128),
  attachmentTokens: z.array(z.string().regex(/^out_[0-9a-f-]{36}$/)).min(1).max(10)
    .refine((tokens) => new Set(tokens).size === tokens.length, { message: "附件不能重复添加。" }),
}).strict();

export const submissionsQuerySchema = z.object({
  accountId: z.string().min(1).max(128),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();

/**
 * The move-target vocabulary, shared by every entry point that names one: the
 * single-message route, the explicit batch route, and a predicate-wide job.
 * Spelling it out per schema let the job copy fall two members short of the
 * others, and the renderer's report-spam action — `junk`, as `inbox` is the
 * recovery path — built a payload `POST /api/batch-jobs` rejected outright
 * before a job was ever created. `MessageMoveTarget` in move-destinations.ts is
 * the engine-side twin of this set; the engine resolves each member's
 * destination by SPECIAL-USE.
 */
const moveTargetSchema = z.enum(["archive", "trash", "junk", "inbox"]);

export const messageMoveSchema = z.object({
  target: moveTargetSchema,
}).strict();

export const messageFlagsPatchSchema = z.object({
  seen: z.boolean().optional(),
  flagged: z.boolean().optional(),
}).strict().refine(
  (patch) => patch.seen !== undefined || patch.flagged !== undefined,
  { message: "至少需要更新已读或标星状态。" },
);

// One batch request becomes ONE account-queue operation (one write-slot
// acquisition). The old 100-id cap forced the renderer to split a large
// selection into sequential requests, each reacquiring the slot that IMAP
// sync shares — a flag toggle behind a batch waited seconds (measured 16s).
// 5000 covers a fully loaded mailbox; SQLite's variable limit (32766 default)
// is not a constraint.
export const batchMessageIdsSchema = z.array(z.string().min(1)).min(1).max(5000)
  .refine((ids) => new Set(ids).size === ids.length, { message: "邮件不能重复选择。" });

export const batchMessageFlagsPatchSchema = z.object({
  ids: batchMessageIdsSchema,
  patch: messageFlagsPatchSchema,
}).strict();

export const batchMessageMoveSchema = z.object({
  ids: batchMessageIdsSchema,
  target: moveTargetSchema,
}).strict();

export const batchJobQuerySchema = z.object({
  accountId: z.string().min(1).optional(),
  folder: z.string().min(1).optional(),
  q: z.string().max(500).optional(),
  starred: z.boolean().optional(),
  unread: z.boolean().optional(),
  archived: z.boolean().optional(),
  snoozed: z.boolean().optional(),
  hasAttachments: z.boolean().optional(),
  attachmentsOnly: z.boolean().optional(),
  attachmentKind: z.enum(ATTACHMENT_KINDS as unknown as [AttachmentKind, ...AttachmentKind[]]).optional(),
  // Date bounds are normalized to UTC instants so the resolver can compare
  // them directly against the stored sent timestamps.
  after: z.string().refine((value) => !Number.isNaN(Date.parse(value)), { message: "Invalid after date." })
    .transform((value) => new Date(value).toISOString()).optional(),
  before: z.string().refine((value) => !Number.isNaN(Date.parse(value)), { message: "Invalid before date." })
    .transform((value) => new Date(value).toISOString()).optional(),
  scope: z.literal("all").optional(),
}).strict();

export const batchJobCreateSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("flags"),
    patch: messageFlagsPatchSchema,
    query: batchJobQuerySchema,
  }).strict(),
  z.object({
    kind: z.literal("move"),
    target: moveTargetSchema,
    query: batchJobQuerySchema,
  }).strict(),
]);

export const interfaceLocaleSchema = z.string().trim().max(32)
  .refine((value) => Boolean(supportedLocale(value)), { message: "Unsupported interface language." })
  .transform((value) => supportedLocale(value)!);

export const messageTranslationSchema = z.object({
  targetLocale: interfaceLocaleSchema,
}).strict();

export const translationConfigurationPatchSchema = z.object({
  endpoint: z.string().trim().max(2_048).optional(),
  apiKey: z.string().max(2_048).optional(),
  clearApiKey: z.boolean().optional(),
  timeoutMs: z.number().int().min(1_000).max(60_000).optional(),
  primary: z.enum(["google", "mymemory", "custom"]).optional(),
  backup: z.enum(["google", "mymemory", "custom"]).optional(),
  clearEndpoint: z.boolean().optional(),
}).strict().refine(
  (patch) => Object.keys(patch).length > 0,
  { message: "At least one translation configuration value is required." },
).refine(
  (patch) => patch.primary === undefined || patch.primary !== patch.backup,
  { message: "Translation providers must be distinct." },
);

/**
 * The PATCH shape is the wire contract from @nami/agent-contracts; the only
 * server-side tightening is `locale`, which must be a supported locale.
 */
export const settingsPatchSchema = appSettingsPatchSchema
  .omit({ locale: true })
  .extend({ locale: interfaceLocaleSchema.optional() })
  .strict();

const agentProviderFields = z.object({
  label: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(256),
  timeoutMs: z.number().int().min(1_000).max(120_000),
  allowCloudMailContent: z.boolean(),
  makeDefault: z.boolean().optional(),
  contextWindowTokens: z.number().int().min(1_000).max(2_000_000).nullable().optional(),
  maxOutputTokens: z.number().int().min(256).max(64_000).nullable().optional(),
  modalities: modelInputModalitiesSchema.optional(),
}).strict();

export const agentProviderSchema = z.discriminatedUnion("kind", [
  agentProviderFields.extend({
    kind: agentProviderKindSchema.exclude(["chatgpt-plan"]),
    endpoint: z.string().trim().min(1).max(2_048),
    embeddingModel: z.string().trim().max(256).optional(),
    apiKey: z.string().max(8_192).optional(),
    clearApiKey: z.boolean().optional(),
  }),
  agentProviderFields.extend({
    kind: z.literal("chatgpt-plan"),
    endpoint: z.literal(SIWC_RESOURCE),
    credentialId: z.string().trim().min(1).max(128),
  }),
]);

export const agentMcpServerSchema = z.object({
  label: z.string().trim().min(1).max(128),
  command: z.string().trim().min(1).max(1_024),
  args: z.array(z.string().max(1_024)).max(128).optional(),
  env: z.record(z.string().max(256), z.string().max(8_192)).refine((value) => Object.keys(value).length <= 128, "环境变量数量超过限制。").optional(),
  envRemove: z.array(z.string().trim().min(1).max(256)).max(128).optional(),
  cwd: z.string().trim().max(2_048).optional(),
  timeoutMs: z.number().int().min(5_000).max(180_000),
  enabled: z.boolean(),
}).strict();

export const agentScopeSchema = z.object({
  mode: z.enum(["all_accounts", "selected_account", "current_message"]),
  accountIds: z.array(z.string().trim().min(1).max(128)).max(100),
  messageIds: z.array(z.string().trim().min(1).max(128)).max(100),
}).strict();

export const agentConversationCreateSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  providerId: z.string().trim().min(1).max(128).optional(),
  scope: agentScopeSchema.optional(),
}).strict();

export const agentConversationPatchSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  // Persisting a per-conversation model choice makes the server record the
  // single authoritative source; the renderer keeps no cross-session copy.
  providerId: z.string().trim().min(1).max(128).optional(),
}).strict().refine(
  (value) => (value.title !== undefined) !== (value.providerId !== undefined),
  // Exactly one field per PATCH: a body carrying both would otherwise apply
  // one silently and drop the other.
  { message: "需要且仅能提供 title 或 providerId 之一。" },
);

export const agentMessageSchema = z.object({
  content: z.string().trim().min(1).max(16_000),
  providerId: z.string().trim().min(1).max(128),
  mode: z.enum(["agent", "chat"]),
  scope: agentScopeSchema,
  // Client-generated id of the optimistic user row (agentIdentifier charset).
  // The server persists the turn under it so a mid-session revoke addresses a
  // row the server knows instead of 404-ing on a client-only id.
  clientMessageId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "Expected an opaque identifier.").max(128).optional(),
  // Client-generated id of the optimistic assistant row (same charset): the
  // in-flight reply and the persisted turn are published under it so streamed
  // deltas keep folding into the row the client already rendered.
  clientAssistantMessageId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "Expected an opaque identifier.").max(128).optional(),
  // Historical field kept optional for old clients; the current UI no longer
  // sends it (references carry the user-chosen mail context instead).
  context: z.object({
    currentMessageId: z.string().trim().min(1).max(128).optional(),
  }).strict().optional(),
  quote: z.string().trim().max(1_000).optional(),
  attachments: z.array(z.object({
    name: z.string().trim().min(1).max(768),
    type: z.string().trim().max(255).default("application/octet-stream"),
    token: z.string().regex(/^out_[0-9a-f-]{36}$/).optional(),
    accountId: z.string().trim().min(1).max(128).optional(),
    // The Electron client includes the extracted file path for tools that
    // re-read local files; it is opaque metadata to the server.
    path: z.string().trim().max(2_048).optional(),
    // Extracted file text carried separately from the user-visible content so
    // the transcript stays clean; capped a little above the client truncation
    // so a truncated file still signals its marker via length.
    text: z.string().max(64_000).optional(),
    dataUrl: z.string().max(15_000_000).optional(),
    mimeType: z.string().trim().max(128).optional(),
  }).strict()).max(10).optional(),
  references: z.array(z.object({
    id: z.string().trim().min(1).max(128),
    subject: z.string().trim().max(500).optional(),
  }).strict()).max(8).optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
}).strict();

export const agentConversationQuerySchema = z.object({
  query: z.string().trim().max(256).optional(),
}).strict();

export const agentConfirmationDecisionSchema = z.object({
  decision: z.enum(["approve", "reject"]),
}).strict();

export const agentMemoryQuerySchema = z.object({
  kind: agentMemoryKindSchema.optional(),
  accountId: z.string().trim().min(1).max(128).optional(),
  query: z.string().trim().max(256).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict();

export const agentMemoryParamsSchema = z.object({
  id: z.string().trim().min(1).max(128),
}).strict();

export const agentMemoryCreateSchema = z.object({
  kind: agentMemoryKindSchema.optional(),
  accountId: z.string().trim().min(1).max(128).optional(),
  summary: z.string().trim().min(1).max(500),
  detail: z.string().trim().max(4_000).optional(),
  occurredAt: z.string().trim().min(1).max(64).optional(),
}).strict();

export const autoReplySimulateSchema = z.object({
  accountEmail: z.string().trim().email().optional().or(z.literal("")),
  fromName: z.string().trim().max(128).optional(),
  fromAddress: z.string().trim().email(),
  subject: z.string().trim().max(512),
  textBody: z.string().max(100_000),
  snippet: z.string().max(2_000).optional(),
  mailbox: z.string().trim().default("INBOX"),
  folderSpecialUse: z.string().trim().optional(),
  autoSubmitted: z.string().trim().optional(),
  listUnsubscribe: z.string().trim().optional(),
  precedence: z.string().trim().optional(),
  simulateAsContact: z.boolean().optional(),
  forceLlm: z.boolean().optional(),
}).strict();
