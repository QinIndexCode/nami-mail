import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  folderRank,
  isOAuthOnlyProvider,
  mailFailure,
  manualProvider,
  oauthProviderFor,
  oauthRequiredBody,
  passwordCredentialIdentity,
  providerDiscovery,
  validationMessage,
} from "../helpers.js";
import {
  accountById,
  accountExists,
  accountIdByEmail,
  deleteAccountRowWithOptimizedCascade,
  insertPasswordAccountRow,
  listAccountRows,
  listFolderRows,
  updateAccountDisplayName,
  updateAccountSignature,
} from "../account-store.js";
import { folderCounts } from "../folder-counts.js";
import { isAccountSyncing } from "../sync-locks.js";
import {
  accountDiscoverySchema,
  accountDisplayNamePatchSchema,
  accountSignaturePatchSchema,
  credentialsSchema,
  manualAccountSchema,
  submissionsQuerySchema,
} from "../schemas.js";
import { detectProvider, loginUsername, resolveProvider, type DetectedProvider } from "../providers.js";
import { mailErrorCode, testAccountConnection } from "../mail.js";
import {
  discardOutboundAttachmentsForAccount,
  outboundAttachmentDirectory,
} from "../outbound-attachments.js";
import {
  markSubmissionConfirmed,
  recordSubmissionVerification,
  submissionForId,
  submissionVerificationForId,
  submissionsForAccount,
} from "../outbox.js";
import { verifySubmissionInSentMailbox } from "../sync-sent-verify.js";
import { emitAccountSynced, emitSyncProgress } from "../events.js";
import { getSyncMessageLimit } from "../settings.js";
import { syncAccount } from "../sync.js";
import {
  publicAccount,
  type AccountRecord,
  type RuntimeContext,
} from "../types.js";
import {
  ACCOUNT_CREDENTIAL_CRYPTO_VERSION,
  encryptAccountPassword,
} from "../account-credentials.js";
import { ROUTE_ERROR_CODES } from "./error-codes.js";

export type AccountRouteDeps = {
  context: RuntimeContext;
  log: FastifyInstance["log"];
};

export function registerAccountRoutes(
  app: FastifyInstance,
  deps: AccountRouteDeps,
): void {
  const { context, log } = deps;

  app.post("/api/accounts/discover", async (request, reply) => {
    const parsed = accountDiscoverySchema.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({
          ok: false,
          code: ROUTE_ERROR_CODES.invalid_argument,
          message: validationMessage(parsed.error),
        });
    try {
      const provider = await resolveProvider(parsed.data.email);
      const oauthProvider = oauthProviderFor(provider);
      return {
        ok: true,
        provider: providerDiscovery(provider),
        oauthProvider: oauthProvider ?? null,
        oauthAvailable: Boolean(
          oauthProvider && context.oauthService?.isConfigured(oauthProvider),
        ),
      };
    } catch {
      log.warn(
        { domain: parsed.data.email.slice(parsed.data.email.lastIndexOf("@") + 1) },
        "Mailbox provider discovery failed",
      );
      return reply
        .code(422)
        .send({
          ok: false,
          code: ROUTE_ERROR_CODES.discovery_failed,
          message: "无法完成服务商发现，请改用手动配置。",
        });
    }
  });

  app.post("/api/accounts/manual", async (request, reply) => {
    const parsed = manualAccountSchema.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({
          ok: false,
          code: ROUTE_ERROR_CODES.invalid_argument,
          message: validationMessage(parsed.error),
        });
    const existing = accountIdByEmail(context.db, parsed.data.email);
    if (existing)
      return reply
        .code(409)
        .send({ ok: false, code: ROUTE_ERROR_CODES.account_exists, message: "该邮箱已经添加。" });

    let detected: DetectedProvider;
    try {
      detected = await resolveProvider(parsed.data.email);
    } catch {
      detected = detectProvider(parsed.data.email);
    }
    if (isOAuthOnlyProvider(detected))
      return reply.code(422).send(oauthRequiredBody(detected));

    const provider = manualProvider(detected, parsed.data);
    const imapUsername =
      parsed.data.imapUsername ?? loginUsername(parsed.data.email, provider, "imap");
    const smtpUsername =
      parsed.data.smtpUsername ?? loginUsername(parsed.data.email, provider, "smtp");
    try {
      await testAccountConnection(parsed.data.email, parsed.data.password, provider, {
        imap: imapUsername,
        smtp: smtpUsername,
      });
    } catch (error) {
      const failure = mailFailure(error, detected.credentialHint);
      log.warn(
        { provider: detected.id, domain: detected.domain, code: failure.body.code },
        failure.body.message,
      );
      return reply
        .code(failure.statusCode)
        .send({ ...failure.body, provider: detected.name });
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    const credentialIdentity = passwordCredentialIdentity(
      id,
      parsed.data.email,
      provider,
      { imap: imapUsername, smtp: smtpUsername },
    );
    insertPasswordAccountRow(context.db, {
      id,
      email: parsed.data.email,
      providerId: provider.id,
      providerName: provider.name,
      encryptedPassword: encryptAccountPassword(credentialIdentity, parsed.data.password, context.masterKey),
      credentialCryptoVersion: ACCOUNT_CREDENTIAL_CRYPTO_VERSION,
      imapHost: provider.imap.host,
      imapPort: provider.imap.port,
      imapSecure: provider.imap.secure,
      imapTransport: provider.imap.transport,
      imapUsername,
      smtpHost: provider.smtp.host,
      smtpPort: provider.smtp.port,
      smtpSecure: provider.smtp.secure,
      smtpTransport: provider.smtp.transport,
      smtpUsername,
      usernameMode: provider.usernameMode ?? "email",
      createdAt: now,
    });

    void syncAccount(
      context.db,
      context.masterKey,
      id,
      getSyncMessageLimit(context.db),
      context.oauthService,
      context.agentMailEvents,
      // Process shutdown stops this pass; a client navigating away after the
      // 201 must not (that is what the interactive sync route's own request
      // signal is for).
      context.syncShutdownSignal,
      (progress) => emitSyncProgress(context.serverEvents, progress.accountId, progress.folder, progress.processed, progress.totalEstimate),
    )
      .then(() => emitAccountSynced(context.db, context.serverEvents, id))
      .catch((error) => {
        const failure = mailFailure(error, detected.credentialHint);
        log.warn(
          { accountId: id, code: failure.body.code },
          "Initial manually configured mailbox sync failed",
        );
      });
    const row = accountById(context.db, id) as AccountRecord;
    return reply
      .code(201)
      .send({
        ok: true,
        account: publicAccount(row, isAccountSyncing(row.id)),
        sync: null,
        syncWarning: row.last_sync_warning_code,
      });
  });

  app.post("/api/accounts/test", async (request, reply) => {
    const parsed = credentialsSchema.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: validationMessage(parsed.error) });
    const provider = await resolveProvider(parsed.data.email);
    if (isOAuthOnlyProvider(provider))
      return reply.code(422).send(oauthRequiredBody(provider));
    try {
      const result = await testAccountConnection(
        parsed.data.email,
        parsed.data.password,
        provider,
      );
      return {
        ok: true,
        provider: provider.name,
        folders: result.folders,
        smtp: result.smtp,
        warning: provider.basicAuthLimited ? provider.credentialHint : null,
      };
    } catch (error) {
      const failure = mailFailure(error, provider.credentialHint);
      log.warn(
        { provider: provider.id, domain: provider.domain, code: failure.body.code },
        failure.body.message,
      );
      return reply
        .code(failure.statusCode)
        .send({ ...failure.body, provider: provider.name });
    }
  });

  app.get("/api/accounts", async () => {
    const rows = listAccountRows(context.db);
    const folderRows = listFolderRows(context.db);
    return rows.map((row) => {
      // Metadata and ordering still come from `folders`; only the two numbers
      // come from `messages`, derived per account (contract §4.5, I4). Every
      // folder the sidebar lists is in `folderCounts` -- it is keyed on that same
      // table -- so the zero fallback below is defensive, not a real case.
      const counts = new Map(folderCounts(context.db, row.id).map((count) => [count.path, count]));
      return {
        ...publicAccount(row, isAccountSyncing(row.id)),
        folders: folderRows
          .filter((folder) => folder.account_id === row.id)
          .sort(
            (a, b) =>
              folderRank(a) - folderRank(b) ||
              String(a.name).localeCompare(String(b.name)),
          )
          .map((folder) => ({
            path: folder.path,
            name: folder.name,
            specialUse: folder.special_use,
            total: counts.get(folder.path)?.total ?? 0,
            unseen: counts.get(folder.path)?.unseen ?? 0,
          })),
      };
    });
  });

  app.post("/api/accounts", async (request, reply) => {
    const parsed = credentialsSchema.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: validationMessage(parsed.error) });
    const existing = accountIdByEmail(context.db, parsed.data.email);
    if (existing)
      return reply
        .code(409)
        .send({ ok: false, code: ROUTE_ERROR_CODES.account_exists, message: "该邮箱已经添加。" });
    const provider = await resolveProvider(parsed.data.email);
    if (isOAuthOnlyProvider(provider))
      return reply.code(422).send(oauthRequiredBody(provider));
    try {
      await testAccountConnection(parsed.data.email, parsed.data.password, provider);
    } catch (error) {
      const failure = mailFailure(error, provider.credentialHint);
      log.warn(
        { provider: provider.id, domain: provider.domain, code: failure.body.code },
        failure.body.message,
      );
      return reply
        .code(failure.statusCode)
        .send({ ...failure.body, provider: provider.name });
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    const imapUsername = loginUsername(parsed.data.email, provider, "imap");
    const smtpUsername = loginUsername(parsed.data.email, provider, "smtp");
    const credentialIdentity = passwordCredentialIdentity(
      id,
      parsed.data.email,
      provider,
      { imap: imapUsername, smtp: smtpUsername },
    );
    insertPasswordAccountRow(context.db, {
      id,
      email: parsed.data.email,
      providerId: provider.id,
      providerName: provider.name,
      encryptedPassword: encryptAccountPassword(credentialIdentity, parsed.data.password, context.masterKey),
      credentialCryptoVersion: ACCOUNT_CREDENTIAL_CRYPTO_VERSION,
      imapHost: provider.imap.host,
      imapPort: provider.imap.port,
      imapSecure: provider.imap.secure,
      imapTransport: provider.imap.transport,
      imapUsername,
      smtpHost: provider.smtp.host,
      smtpPort: provider.smtp.port,
      smtpSecure: provider.smtp.secure,
      smtpTransport: provider.smtp.transport,
      smtpUsername,
      usernameMode: provider.usernameMode ?? "email",
      createdAt: now,
    });

    void syncAccount(
      context.db,
      context.masterKey,
      id,
      getSyncMessageLimit(context.db),
      context.oauthService,
      context.agentMailEvents,
      // Process shutdown stops this pass; a client navigating away after the
      // 201 must not (that is what the interactive sync route's own request
      // signal is for).
      context.syncShutdownSignal,
      (progress) => emitSyncProgress(context.serverEvents, progress.accountId, progress.folder, progress.processed, progress.totalEstimate),
    )
      .then(() => emitAccountSynced(context.db, context.serverEvents, id))
      .catch((error) => {
        const failure = mailFailure(error, provider.credentialHint);
        log.warn(
          { accountId: id, code: failure.body.code },
          "Initial mailbox sync failed",
        );
      });
    const row = accountById(context.db, id) as AccountRecord;
    return reply
      .code(201)
      .send({
        ok: true,
        account: publicAccount(row, isAccountSyncing(row.id)),
        sync: null,
        syncWarning: row.last_sync_warning_code,
      });
  });

  app.delete<{ Params: { id: string } }>(
    "/api/accounts/:id",
    async (request, reply) => {
      const account = accountExists(context.db, request.params.id);
      if (!account)
        return reply
          .code(404)
          .send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "邮箱不存在。" });
      try {
        discardOutboundAttachmentsForAccount(
          context.db,
          outboundAttachmentDirectory(context),
          request.params.id,
        );
      } catch (error) {
        log.warn(
          { error, accountId: request.params.id },
          "Could not clean outbound attachments while removing account",
        );
      }
      if (context.agentMailEvents) {
        const deletion = context.agentMailEvents.beginAccountDeletion(
          request.params.id,
          () => {
            const removed = deleteAccountRowWithOptimizedCascade(
              context.db,
              request.params.id,
            );
            if (!removed)
              throw new Error(
                "Account deletion did not remove the primary account row.",
              );
          },
        );
        try {
          context.agentMailEvents.completeAccountDeletion(
            request.params.id,
            deletion.deletionGeneration,
          );
        } catch (error) {
          log.error(
            { error, accountId: request.params.id },
            "Agent account deletion finalization deferred",
          );
        }
      } else {
        const removed = deleteAccountRowWithOptimizedCascade(
          context.db,
          request.params.id,
        );
        if (!removed)
          return reply
            .code(404)
            .send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "邮箱不存在。" });
      }
      try {
        await context.onAccountDeleted?.(request.params.id);
      } catch (error) {
        log.warn(
          { error, accountId: request.params.id },
          "Post-deletion account cleanup failed",
        );
      }
      return { ok: true };
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/accounts/:id/signature",
    async (request, reply) => {
      const parsed = accountSignaturePatchSchema.safeParse(request.body);
      if (!parsed.success)
        return reply
          .code(400)
          .send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: validationMessage(parsed.error) });
      const changes = updateAccountSignature(context.db, request.params.id, parsed.data.signature);
      if (!changes)
        return reply
          .code(404)
          .send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "邮箱不存在。" });
      return { ok: true };
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/accounts/:id/display-name",
    async (request, reply) => {
      const parsed = accountDisplayNamePatchSchema.safeParse(request.body);
      if (!parsed.success)
        return reply
          .code(400)
          .send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: validationMessage(parsed.error) });
      const changes = updateAccountDisplayName(context.db, request.params.id, parsed.data.displayName);
      if (!changes)
        return reply
          .code(404)
          .send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "邮箱不存在。" });
      return { ok: true };
    },
  );

  app.get<{
    Querystring: { accountId?: string; limit?: string };
  }>("/api/submissions", async (request, reply) => {
    const parsed = submissionsQuerySchema.safeParse(request.query);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: validationMessage(parsed.error) });
    const account = accountExists(context.db, parsed.data.accountId);
    if (!account)
      return reply
        .code(404)
        .send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "发件邮箱不存在。" });
    return {
      items: submissionsForAccount(
        context.db,
        context.masterKey,
        parsed.data.accountId,
        parsed.data.limit,
      ),
    };
  });

  app.get<{ Params: { id: string } }>(
    "/api/submissions/:id",
    async (request, reply) => {
      const id = z.uuid().safeParse(request.params.id);
      if (!id.success)
        return reply
          .code(400)
          .send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: "发送记录标识无效。" });
      const submission = submissionForId(
        context.db,
        context.masterKey,
        id.data,
      );
      if (!submission)
        return reply
          .code(404)
          .send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "发送记录不存在。" });
      return { ok: true, submission };
    },
  );

  // Single-message Sent-folder verification (E). This is IMAP-only: it never
  // calls SMTP, so the manual check cannot create a duplicate message. The
  // three business outcomes are returned with HTTP 200 — including
  // `unavailable` — so the renderer shows the neutral "status unchanged" note
  // instead of treating a mailbox/network failure as a request error.
  const inFlightVerifySent = new Set<string>();
  const lastVerifySentAt = new Map<string, number>();
  const VERIFY_SENT_COOLDOWN_MS = 5_000;
  app.post<{ Params: { id: string } }>(
    "/api/submissions/:id/verify-sent",
    async (request, reply) => {
      const id = z.uuid().safeParse(request.params.id);
      if (!id.success)
        return reply
          .code(400)
          .send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: "发送记录标识无效。" });
      const submission = submissionForId(context.db, context.masterKey, id.data);
      if (!submission)
        return reply
          .code(404)
          .send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "发送记录不存在。" });

      if (submission.deliveryStatus === "confirmed") {
        const persisted = submissionVerificationForId(context.db, context.masterKey, submission.id);
        return {
          ok: true,
          confirmed: true,
          verification: { state: "found" as const, checkedAt: persisted?.checkedAt ?? null },
          submission,
        };
      }
      // Only rows with an SMTP outcome behind them are verifiable. Pending and
      // in-flight (`submitting`) rows are owned by the send runner, which arms
      // verification itself at the terminal/uncertain branches.
      if (
        submission.deliveryStatus !== "unknown_delivery"
        && submission.deliveryStatus !== "failed"
        && submission.deliveryStatus !== "submitted"
      ) {
        return reply.code(409).send({
          ok: false,
          code: ROUTE_ERROR_CODES.conflict,
          message: "该发送记录当前状态无需核查，请在发送结束后再试。",
        });
      }

      const now = Date.now();
      const lastStarted = lastVerifySentAt.get(submission.id);
      if (inFlightVerifySent.has(submission.id) || (lastStarted !== undefined && now - lastStarted < VERIFY_SENT_COOLDOWN_MS)) {
        return reply.code(429).send({
          ok: false,
          code: ROUTE_ERROR_CODES.conflict,
          message: "正在核查或操作过于频繁，请稍后再试。",
        });
      }
      inFlightVerifySent.add(submission.id);
      lastVerifySentAt.set(submission.id, now);
      const previousVerification = submissionVerificationForId(context.db, context.masterKey, submission.id);
      const nextAttempts = Math.min(100, (previousVerification?.attempts ?? 0) + 1);
      const checkedAt = new Date(now).toISOString();
      try {
        const foundInSent = await verifySubmissionInSentMailbox(
          context.db,
          context.masterKey,
          submission.accountId,
          submission.messageId,
          context.oauthService,
        );
        if (foundInSent) {
          const confirmed = markSubmissionConfirmed(context.db, context.masterKey, submission.id);
          recordSubmissionVerification(context.db, context.masterKey, submission.id, {
            state: "found",
            checkedAt,
            attempts: nextAttempts,
            lastErrorCode: null,
          });
          const latest = submissionForId(context.db, context.masterKey, submission.id) ?? confirmed;
          return {
            ok: true,
            confirmed: latest.deliveryStatus === "confirmed",
            verification: { state: "found" as const, checkedAt },
            submission: latest,
          };
        }
        recordSubmissionVerification(context.db, context.masterKey, submission.id, {
          state: "absent",
          checkedAt,
          attempts: nextAttempts,
          lastErrorCode: null,
        });
        return {
          ok: true,
          confirmed: false,
          verification: { state: "absent" as const, checkedAt },
          submission: submissionForId(context.db, context.masterKey, submission.id) ?? submission,
        };
      } catch (error) {
        // A mailbox/transport failure is the third business state, not a
        // request failure: answer 200 with `state: "unavailable"` and the safe
        // normalized code. Never echo the raw error message.
        const code = mailErrorCode(error);
        try {
          recordSubmissionVerification(context.db, context.masterKey, submission.id, {
            state: "unavailable",
            checkedAt,
            attempts: nextAttempts,
            lastErrorCode: code,
          });
        } catch {
          // The live conclusion still reaches the caller; durability is best effort.
        }
        return reply.code(200).send({
          ok: true,
          confirmed: false,
          verification: { state: "unavailable" as const, checkedAt, code },
          submission: submissionForId(context.db, context.masterKey, submission.id) ?? submission,
        });
      } finally {
        inFlightVerifySent.delete(submission.id);
        lastVerifySentAt.set(submission.id, Date.now());
        if (lastVerifySentAt.size > 200) {
          for (const [key, ts] of lastVerifySentAt) {
            if (!inFlightVerifySent.has(key) && Date.now() - ts >= VERIFY_SENT_COOLDOWN_MS) lastVerifySentAt.delete(key);
          }
        }
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/accounts/:id/sync",
    async (request, reply) => {
      const id = z.uuid().safeParse(request.params.id);
      if (!id.success)
        return reply
          .code(400)
          .send({ ok: false, code: ROUTE_ERROR_CODES.invalid_argument, message: "账号标识无效。" });
      const accountId = id.data;
      const syncController = new AbortController();
      const syncRuntimeCap = setTimeout(() => syncController.abort(), 3 * 60_000);
      request.raw.once("aborted", () => syncController.abort());
      // The request cap and a client disconnect stay request-scoped; the
      // runtime's shutdown signal joins them so a process shutdown stops this
      // pass too. Either source aborting must unwind the work, and neither
      // aborts when the other side fires.
      const syncSignal = context.syncShutdownSignal
        ? AbortSignal.any([syncController.signal, context.syncShutdownSignal])
        : syncController.signal;
      try {
        const result = await syncAccount(
          context.db,
          context.masterKey,
          accountId,
          getSyncMessageLimit(context.db),
          context.oauthService,
          context.agentMailEvents,
          syncSignal,
        );
        emitAccountSynced(context.db, context.serverEvents, accountId);
        return { ok: true, ...result };
      } catch (error) {
        if (syncSignal.aborted) {
          return reply
            .code(499)
            .send({
              ok: false,
              code: ROUTE_ERROR_CODES.cancelled,
              message: "同步已取消或超时。",
            });
        }
        const account = accountById(context.db, accountId);
        const failure = mailFailure(
          error,
          account ? detectProvider(account.email).credentialHint : undefined,
        );
        return reply.code(failure.statusCode).send(failure.body);
      } finally {
        clearTimeout(syncRuntimeCap);
      }
    },
  );
}
