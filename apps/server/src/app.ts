import fs, { appendFileSync } from "node:fs";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { AgentService } from "./agent-service.js";
import { AgentMailChangeBridge } from "./agent/mail-change-bridge.js";
import { SqliteMailApplicationService } from "./agent/sqlite-mail-application-service.js";
import { EncryptedAgentMemoryStore } from "./agent/memory.js";
import { registerAgentRoutes } from "./routes/agent.js";
import { registerChatGptPlanRoutes } from "./routes/chatgpt-plan.js";
import { registerAccountRoutes } from "./routes/accounts.js";
import { registerTranslationRoutes } from "./routes/translation.js";
import { registerCalendarRoutes } from "./routes/calendar.js";
import { registerContactRoutes } from "./routes/contacts.js";
import { registerAvatarRoutes } from "./routes/avatars.js";
import { registerFilterRuleRoutes } from "./routes/filter-rules.js";
import { registerMessageRoutes } from "./routes/messages.js";
import { registerTemplateRoutes } from "./routes/templates.js";
import { registerOAuthRoutes } from "./routes/oauth.js";
import { registerEventsRoutes } from "./routes/events.js";
import { bindVerificationMailEvents, readVerificationMailNotices } from "./verification-mail-notices.js";
import { registerBackupRoutes } from "./routes/backup.js";
import { registerImagePolicyRoutes } from "./routes/image-policy.js";
import { registerPortableBackupRoutes } from "./routes/portable-backup.js";
import { registerTaskRecoveryRoutes } from "./routes/task-recovery.js";
import { registerMaintenanceRoutes } from "./routes/maintenance.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerOutboundAttachmentRoutes } from "./routes/outbound-attachments.js";
import { registerBatchJobRoutes } from "./routes/batch-jobs.js";
import { registerTaskRoutes } from "./routes/tasks.js";
import {
  acceptFlagsTask,
  acceptMoveTask,
  acceptPreparedSendTask,
  clearOrphanedFlagsMarkers,
  createTaskExecution,
  replayTaskSettlementObligations,
  sealMigratedTaskPayloads,
  type CommitTaskDeps,
  type MoveTaskDestination,
  type TaskScheduler,
} from "./tasks/index.js";
import type { MessageFlagsPatch } from "./message-flags.js";
import { scheduleSentSubmissionVerification } from "./sync-sent-verify.js";
import {
  mailFailure,
  oauthProviderFor,
  providerInfo,
} from "./helpers.js";
import { emitSettingsChanged } from "./events.js";
import { serverLog } from "./logging.js";
import { config, isLoopbackRemoteAddress } from "./config.js";
import {
  migrateMessageStorage,
  ensureAttachmentMetadata,
} from "./message-storage.js";
import { ensureMessageFtsIndex, messageFtsDrift } from "./message-search.js";
import { backfillRedactMessageSnippets } from "./sync.js";
import { mailboxBadges } from "./folder-counts.js";
import {
  migrateOutboundAttachments,
  outboundAttachmentDirectory,
} from "./outbound-attachments.js";
import { hasStoredCustomBackground, migrateCustomBackground } from "./background-image.js";
import {
  migrateOutboundSubmissionStorage,
  recoverInterruptedSubmissions,
} from "./outbox.js";
import { normalizeScheduledTimesMigration } from "./scheduled-times-migration.js";
import { defaultProviderFactory, setProviderFactory } from "./provider/index.js";
import { providerPresets } from "./providers.js";
import { TranslationConfigurationStore } from "./translation-configuration.js";
import { contentSecurityPolicy } from "./security/csp.js";
import { seedBuiltinTemplates } from "./templates.js";
import {
  getSyncMessageLimit,
} from "./settings.js";
import { type AccountRecord, type RuntimeContext, type TranslationServiceLike } from "./types.js";

// Re-exported from helpers.ts for backward compatibility (used by tests).
import { MAX_BACKGROUND_UPLOAD_BYTES } from "./helpers.js";
export { MAX_BACKGROUND_UPLOAD_BYTES };

// Bound and retention for the append-only startup request log (startup-request-log.jsonl):
// without it the first-60s capture grows forever (~10-60KB per boot). Each
// line is self-contained, so keeping the trailing window (up to 14 days / 5000
// lines) loses nothing structural while letting old logs expire cleanly.
const startupRequestLogMaxLines = 5000;
const startupRequestLogMaxAgeMs = 14 * 24 * 60 * 60 * 1000;
const startupRequestLogCleanupIntervalMs = 24 * 60 * 60 * 1000;

function isStartupRequestLineExpired(line: string, cutoffMs: number): boolean {
  try {
    const parsed = JSON.parse(line) as { t?: unknown };
    if (typeof parsed.t !== "string") return false;
    const timestamp = Date.parse(parsed.t);
    return Number.isFinite(timestamp) && timestamp < cutoffMs;
  } catch {
    return false;
  }
}

export function pruneStartupRequestLog(logPath: string, nowMs = Date.now()): void {
  try {
    if (!fs.existsSync(logPath)) return;
    const cutoffMs = nowMs - startupRequestLogMaxAgeMs;
    const lines = fs.readFileSync(logPath, "utf8").split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const active = lines.filter((line) => !isStartupRequestLineExpired(line, cutoffMs));
    const expiredAny = active.length !== lines.length;
    if (!expiredAny && active.length <= startupRequestLogMaxLines) return;
    const retained = active.length > startupRequestLogMaxLines ? active.slice(-startupRequestLogMaxLines) : active;
    if (retained.length === 0) {
      fs.unlinkSync(logPath);
      return;
    }
    fs.writeFileSync(logPath, `${retained.join("\n")}\n`, "utf8");
  } catch {
    // Best-effort instrumentation; a read-only data dir must not break boot.
  }
}

export type BuildAppOptions = {
  // Empty in browser-only development. The desktop host passes a fresh token
  // through this option rather than persisting it with the mail database.
  localApiAccessToken?: string;
  // The owning runtime aborts in-flight external translation requests before
  // Fastify begins waiting for open request handlers during shutdown.
  translationAbortSignal?: AbortSignal;
  // Startup instrumentation: buildApp reports the elapsed time of each of its
  // internal phases (migrations, service construction, route registration,
  // static file serving) so a slow boot can be attributed precisely.
  onStartupTiming?: (stage: string, elapsedMs: number) => void;
  /**
   * Called once, with the scheduler this app built, before any route can accept
   * work.
   *
   * The runtime constructs its Agent mail service before it calls `buildApp`
   * (the Agent service needs it), while the scheduler only exists inside this
   * function. This is the seam that lets the already-built service accept sends
   * through the task layer without either owner reaching into the other.
   */
  onTaskSchedulerReady?: (scheduler: TaskScheduler) => void;
};

const localApiAccessHeader = "x-nami-api-token";

function localApiPath(request: FastifyRequest): string | undefined {
  try {
    return new URL(request.raw.url ?? request.url, "http://localhost").pathname;
  } catch {
    return undefined;
  }
}

function isOAuthCallbackPath(pathname: string): boolean {
  return /^\/api\/oauth\/(?:google|microsoft)\/callback$/.test(pathname);
}

function requestLogUrl(request: FastifyRequest): string {
  if (!request.url.includes("?")) return request.url;
  const pathname = localApiPath(request);
  const matchedMailCallback = request.routeOptions?.url === "/api/oauth/:provider/callback";
  return pathname && (pathname === "/auth/callback" || isOAuthCallbackPath(pathname) || matchedMailCallback)
    ? pathname
    : request.url;
}

function requiresLocalApiAccessToken(request: FastifyRequest): boolean {
  const pathname = localApiPath(request);
  if (!pathname || (pathname !== "/api" && !pathname.startsWith("/api/"))) return false;

  // Health probes do not expose mailbox data. OAuth redirects originate in an
  // external browser, so the one-time, state-validated GET callback cannot
  // carry a renderer-only header. OPTIONS has no application side effect and
  // must remain available for CORS preflight handling.
  if ((request.method === "GET" || request.method === "HEAD") && pathname === "/api/health") return false;
  if (request.method === "GET" && isOAuthCallbackPath(pathname)) return false;
  if (request.method === "OPTIONS") return false;
  return true;
}

function hasMatchingLocalApiAccessToken(value: string | string[] | undefined, expected: string): boolean {
  if (typeof value !== "string") return false;
  const received = Buffer.from(value, "utf8");
  const token = Buffer.from(expected, "utf8");
  return received.length === token.length && timingSafeEqual(received, token);
}

// Token-less requests previously trusted any loopback socket peer on the
// strength of "a loopback peer is this machine". DNS rebinding breaks that
// assumption: a browser that resolved an attacker's domain to 127.0.0.1 sends
// same-origin fetches whose socket peer is loopback but whose Host header
// still names the attacker's domain, and CORS never sees those requests. The
// Host header is the remaining signal the server can check, so token-less
// requests must name one of this server's own loopback authorities. This
// check deliberately guards only the token-less fallback in the onRequest
// hook below: requests carrying the desktop API token are already
// authenticated with a capability a rebound page cannot obtain, so desktop
// mode is unaffected.
function isTrustedTokenlessHost(value: string | string[] | undefined, allowedPort: number): boolean {
  // Port 0 asks the OS for a free port, which only the desktop host does —
  // and it always pairs that with a generated token (main.mts). A token-less
  // dynamic port is therefore a misconfiguration: the real bound port is
  // unknowable here, so every token-less request is refused (fail closed).
  if (allowedPort <= 0) return false;
  // HTTP/1.1 requires a Host header on every request, so a missing or empty
  // one is rejected instead of trusted. Node's parser collapses duplicate
  // Host headers to the first value, which must still match an allowed form
  // exactly, so duplication cannot smuggle a second authority past this
  // check.
  if (typeof value !== "string") return false;
  const host = value.trim().toLowerCase();
  if (host === "") return false;
  // Exact match against the loopback authorities this server answers on:
  // the IPv4 loopback, the localhost name, and the bracketed IPv6 loopback
  // form ([::1]:port) browsers send. The comparison is case-insensitive
  // because host names are; anything else — a rebound domain, a foreign
  // port, a missing port — is rejected.
  return host === `127.0.0.1:${allowedPort}`
    || host === `localhost:${allowedPort}`
    || host === `[::1]:${allowedPort}`;
}

export async function buildApp(context: RuntimeContext, options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const buildPhaseStart = performance.now();
  const notePhase = (stage: string): void => {
    options.onStartupTiming?.(stage, Math.round(performance.now() - buildPhaseStart));
  };
  // Applied before anything can open a connection: the seam is process-global,
  // so the earliest possible assignment is the only one that cannot race the
  // first sync. Assigned unconditionally, including when `providers` is absent,
  // so the active factory is always the one the most recently built app asked
  // for — a test that builds an app with a fake and then builds another without
  // one gets the real factory back instead of silently keeping the fake.
  setProviderFactory(context.providers ?? defaultProviderFactory);
  const messageMigration = migrateMessageStorage(context.db, context.masterKey);
  if (messageMigration.unreadable.length > 0) {
    // serverLog: this runs before the fastify instance exists. The rows are not
    // fatal (an isolated damaged payload must not keep the app from starting),
    // but they are the only trace that those messages cannot be opened.
    serverLog.warn(
      { unreadable: messageMigration.unreadable },
      "Some stored message payloads could not be decrypted",
    );
  }
  const attachmentMetadata = ensureAttachmentMetadata(context.db, context.masterKey);
  if (attachmentMetadata.unclassified > 0) {
    serverLog.warn(
      { ...attachmentMetadata },
      "Some message rows kept stale attachment flags because their payload could not be read",
    );
  }
  const ftsIndex = ensureMessageFtsIndex(context.db, context.masterKey);
  if (ftsIndex.skipped.length > 0) {
    // serverLog: this runs before the fastify instance exists. Those messages
    // are permanently unsearchable, so the ids have to reach a log.
    serverLog.warn(
      { indexed: ftsIndex.indexed, skipped: ftsIndex.skipped },
      "Some messages could not be indexed for search",
    );
  }
  backfillRedactMessageSnippets(context.db);
  migrateOutboundAttachments(context.db, outboundAttachmentDirectory(context), context.masterKey);
  migrateCustomBackground(context, context.masterKey);
  migrateOutboundSubmissionStorage(context.db, context.masterKey);
  // The task layer's migration ran inside `openDatabase` (`db.ts`), where the
  // legacy tables are still readable. This is its second half, and it is here
  // rather than there for the reason the module header gives: the backfill cannot
  // seal what it carries, because the master key does not exist yet at open time.
  // Idempotent and deliberately not marker-guarded, so a failure is retried on the
  // next start instead of frozen into a row that never opens.
  const sealedTaskPayloads = sealMigratedTaskPayloads(context.db, context.masterKey);
  if (sealedTaskPayloads) {
    serverLog.info({ sealedTaskPayloads }, "Sealed migrated task payloads");
  }
  // R05: legacy offset-form scheduled times normalize to UTC once; the due
  // queries and the snoozed view compare stored times as strings.
  const normalizedTimes = normalizeScheduledTimesMigration(context.db, context.masterKey);
  if (normalizedTimes.invalid) {
    // serverLog: this runs before the fastify instance exists.
    serverLog.warn({ ...normalizedTimes }, "Found unparseable scheduled times during UTC normalization");
  }
  notePhase("build:message-migrations");
  // The Agent service this function owns (when the runtime did not supply one)
  // writes through the same sink as the runtime's. Wrapping it here is what lets
  // a browser see an Agent write without waiting for the poll; a context with no
  // bus keeps the raw sink, because the wrapper's only job is transport.
  const ownedAgentMailEvents = context.agentMailEvents && context.serverEvents
    ? new AgentMailChangeBridge(context.agentMailEvents, context.serverEvents)
    : context.agentMailEvents;
  // The scheduler is built further down, but the Agent service that sends on its
  // behalf is built here. This holds the acceptance seam open for the service: a
  // closure over a variable assigned once the scheduler exists, rather than a
  // scheduler handed over before it does. Reaching it earlier is impossible in
  // practice (no route is mounted yet) and is an error rather than a fallback
  // because the fallback would be the inlined SMTP this replaced.
  const taskDepsRef: { current?: CommitTaskDeps } = {};
  const acceptPreparedSend = (input: { account: AccountRecord; submissionId: string }) => {
    const taskDeps = taskDepsRef.current;
    if (!taskDeps) throw new Error("Agent submissions cannot be accepted before the task scheduler is built.");
    return acceptPreparedSendTask(taskDeps, input);
  };
  // The other two Agent writes, through the same seam. The flag half carries the
  // Agent event sink so the push task announces its arrival the way every other
  // flags task does; the move half needs nothing beyond the commit.
  const acceptFlags = (input: { messageIds: readonly string[]; patch: MessageFlagsPatch }) => {
    const taskDeps = taskDepsRef.current;
    if (!taskDeps) throw new Error("Agent flag writes cannot be accepted before the task scheduler is built.");
    return acceptFlagsTask(
      {
        db: taskDeps.db,
        masterKey: taskDeps.masterKey,
        scheduler: taskDeps.scheduler,
        ...(ownedAgentMailEvents ? { agentEvents: ownedAgentMailEvents } : {}),
      },
      input,
    );
  };
  const acceptMove = (input: { messageIds: readonly string[]; destination: MoveTaskDestination }) => {
    const taskDeps = taskDepsRef.current;
    if (!taskDeps) throw new Error("Agent moves cannot be accepted before the task scheduler is built.");
    return acceptMoveTask(taskDeps, input);
  };
  const ownedAgentMailApplication = !context.agentService && context.agentLifecycle && context.agentSourceEvents
    ? new SqliteMailApplicationService({
      db: context.db,
      masterKey: context.masterKey,
      oauthService: context.oauthService,
      agentMailEvents: ownedAgentMailEvents,
      syncMessageLimit: getSyncMessageLimit(context.db),
      outboundAttachmentDirectory: outboundAttachmentDirectory(context),
      acceptPreparedSend,
      acceptFlags,
      acceptMove,
    })
    : undefined;
  const ownedAgentService = !context.agentService && context.agentLifecycle && context.agentSourceEvents
    ? new AgentService({
      db: context.db,
      masterKey: context.masterKey,
      lifecycle: context.agentLifecycle,
      sourceEvents: context.agentSourceEvents,
      mailApplication: ownedAgentMailApplication,
      hasCustomBackground: (filename) => hasStoredCustomBackground(context, filename),
      onSettingsChanged: () => emitSettingsChanged(context.serverEvents),
    })
    : undefined;
  const agentService = context.agentService ?? ownedAgentService;
  agentService?.start();
  notePhase("build:agent-service");
  const memoryStore = new EncryptedAgentMemoryStore(context.db, context.masterKey);
  const app = Fastify({
    logger: {
      level: config.logLevel,
      serializers: {
        // OAuth callbacks carry one-time credentials in the query. Keep
        // Fastify's normal request diagnostics and log only their path.
        req(request) {
          const version = request.headers["accept-version"];
          return {
            method: request.method,
            url: requestLogUrl(request),
            version: Array.isArray(version) ? version.join(", ") : version,
            host: request.host,
            remoteAddress: request.ip,
            remotePort: request.socket?.remotePort,
          };
        },
      },
    },
    bodyLimit: 3 * 1024 * 1024,
    // The agent RAG backfill can hold the event loop for tens of seconds on a
    // large mailbox (every message is scanned on first startup); the default
    // 10s avvio timeout would then kill the fastify-static registration and
    // the server would fail to boot.
    pluginTimeout: 60_000,
  });

  // The Sent-folder verification pass, owned by the app rather than by the
  // message routes, because two callers share it: a send route's own submission
  // and the `send` task the scheduler drives. It is created next to the Fastify
  // instance that aborts it.
  //
  // Fastify only runs close hooks once in-flight handlers have drained. Aborting
  // first stops a Sent-folder verification from making shutdown wait out its
  // IMAP timeout; the submission is then re-verified by the outbox sweep.
  const sentVerificationAbortController = new AbortController();
  app.addHook("preClose", () => {
    sentVerificationAbortController.abort();
  });

  const scheduleSentVerification = (submissionId: string): void => {
    scheduleSentSubmissionVerification(
      context.db,
      context.masterKey,
      submissionId,
      context.oauthService,
      {
        abortSignal: sentVerificationAbortController.signal,
        onDeferred: (error) => {
          app.log.info({ submissionId, code: mailFailure(error).body.code }, "Sent-folder verification deferred");
        },
      },
    );
  };

  const translationConfigurationStore = new TranslationConfigurationStore(context.db, context.masterKey, {
    endpoint: config.translationEndpoint,
    apiKey: config.translationApiKey,
    timeoutMs: config.translationTimeoutMs,
  });
  const translationConfigurationManaged = !context.translationService;
  // A single translate-capable service honoring the user's primary/backup
  // provider selection. When no custom endpoint is configured it is a built-in
  // chain (Google -> MyMemory); once the user stores a custom endpoint or
  // chooses a built-in provider explicitly, the chain routes accordingly.
  const translationServiceContainer: { service: TranslationServiceLike } = {
    service: context.translationService ?? translationConfigurationStore.createChain(),
  };
  const translationAbortController = new AbortController();
  const abortTranslationsForShutdown = () => translationAbortController.abort();
  const externalTranslationAbortSignal = options.translationAbortSignal;
  if (externalTranslationAbortSignal?.aborted) abortTranslationsForShutdown();
  else externalTranslationAbortSignal?.addEventListener("abort", abortTranslationsForShutdown, { once: true });
  // Fastify runs onClose only after active handlers have drained. Abort first
  // so a translation request cannot make application shutdown wait for its timeout.
  app.addHook("preClose", () => {
    abortTranslationsForShutdown();
  });
  app.addHook("onClose", async () => {
    externalTranslationAbortSignal?.removeEventListener("abort", abortTranslationsForShutdown);
    await agentService?.close();
  });
  const recoveredSubmissions = recoverInterruptedSubmissions(context.db, context.masterKey);
  if (recoveredSubmissions) {
    app.log.warn({ recoveredSubmissions }, "Marked interrupted SMTP submissions as unknown delivery");
  }
  // A task's terminal status is committed by `settleTask` and its settlement
  // obligations run one statement later as a hook -- a process that died between
  // the two (or a hook that threw, which the scheduler only warns about) left a
  // settled row whose repairs never ran. Re-running them here is safe because
  // every obligation is idempotent; see `replayTaskSettlementObligations`. This
  // pass must run BEFORE `clearOrphanedFlagsMarkers` below: that sweep would
  // remove the very markers the flags rollback restores through. Best effort by
  // design -- a reconciliation problem must never stop the app from booting.
  try {
    const repaired = replayTaskSettlementObligations({ db: context.db, masterKey: context.masterKey });
    if (repaired) app.log.warn({ repaired }, "Replayed settlement obligations a settled task was still owed");
  } catch (replayError) {
    app.log.warn({ error: replayError }, "Could not replay task settlement obligations");
  }
  // Repair `pending_flags_push` markers that no live push is behind, before the
  // resumed work starts: a marker only sync ever clears again is a message whose
  // flags stop following the server for good. Best effort by design — a
  // reconciliation problem must never stop the app from booting.
  //
  // One store holds a marker now. While `operation_queue` outlived the write
  // paths, this call handed the task layer the legacy store's still-held ids,
  // because neither store's reconciliation could see the other's live pushes.
  // The queue is gone, so `clearOrphanedFlagsMarkers` asks `tasks` alone and
  // there is no second answer to reconcile against.
  try {
    const orphaned = clearOrphanedFlagsMarkers(context.db);
    if (orphaned) app.log.warn({ orphaned }, "Cleared flag push markers with no live push");
  } catch (reconcileError) {
    app.log.warn({ error: reconcileError }, "Could not reconcile orphaned flag push markers");
  }
  // The task layer's execution is the only executor this process has. The legacy
  // write queue is gone from it -- its four executors, its durable-job handle
  // rebuild and its boot-time resume were deleted together, because the three
  // only made sense as a set: a resume with no executor would re-enqueue work
  // nobody runs, and an executor with no resume would hold the write slot for
  // work nobody starts. So every `tasks` row now comes from a write path this
  // build switched (a batch acceptance, a flags route, a move, an accepted send)
  // -- except on a database an older build wrote, whose unfinished work still
  // sits in the three legacy stores. `migrateTaskStorageInTransaction` converts
  // those rows, and `openDatabase` runs it on every open (4b): nothing in this
  // process resumes those stores any more, so that migration is the only thing
  // that ever will (contract §十九).
  //
  // The acknowledgement is registered in its own hook rather than reusing the
  // agent service's above: `stop()` clears the due tick, which is what keeps a
  // 15-second timer from holding the process open after close.
  const scheduler = createTaskExecution({
    db: context.db,
    masterKey: context.masterKey,
    outboundAttachmentDirectory: outboundAttachmentDirectory(context),
    scheduleSentVerification,
    ...(context.oauthService ? { accessTokenProvider: context.oauthService } : {}),
    ...(context.agentMailEvents ? { agentMailEvents: context.agentMailEvents } : {}),
    // The move runner's reconcile kick needs both: it answers the renderer's
    // "did my archive land?" itself now that the route no longer does, and
    // process shutdown -- not a client navigating away -- is what may interrupt
    // that pass.
    ...(context.serverEvents ? { serverEvents: context.serverEvents } : {}),
    ...(context.syncShutdownSignal ? { syncAbortSignal: context.syncShutdownSignal } : {}),
    ...(context.onSnoozeReleased ? { onSnoozeReleased: context.onSnoozeReleased } : {}),
  });
  // The runtime's Agent service was built before this one, so it cannot have
  // received a scheduler by constructor injection either; this callback is how
  // it gets one. The holder above is the same answer for the service built above.
  taskDepsRef.current = { db: context.db, masterKey: context.masterKey, scheduler };
  options.onTaskSchedulerReady?.(scheduler);
  app.addHook("onClose", async () => {
    await scheduler.stop();
  });
  void scheduler.resume().then((pending) => {
    if (pending) app.log.warn({ pending }, "Resumed interrupted tasks");
  }).catch((error: unknown) => {
    // Without this handler a database error during resume becomes an unhandled
    // rejection, which terminates the process after the server already started.
    app.log.warn({ error: String(error) }, "Could not resume interrupted tasks");
  });
  const localApiAccessToken = options.localApiAccessToken?.trim() || undefined;

  // Backgrounds and mail attachments use this binary path so image data never
  // expands into a base64 JSON payload.
  //
  // The parser deliberately carries NO bodyLimit. In Fastify a parser-level
  // limit wins whenever a route does not declare one of its own, so the 50 MB
  // that used to live here silently became the effective limit for *every*
  // route in the process — DELETE /api/outbound-attachments, the agent routes
  // and everything else buffered a 40 MB octet-stream body into the heap before
  // the 3 MB server-wide cap could ever apply. Without the override the parser
  // inherits the server's `bodyLimit` (3 MB), and the two routes that genuinely
  // accept large uploads raise their own ceiling in their route options, which
  // take precedence: POST /api/outbound-attachments (10 MB) and
  // POST /api/settings/background (50 MB).
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  // The desktop renderer and its API share one loopback origin. This keeps
  // sanitized mail HTML from loading code or network resources outside it.
  app.addHook("onSend", async (request, reply, payload) => {
    if (!reply.hasHeader("Content-Security-Policy")) {
      reply.header("Content-Security-Policy", contentSecurityPolicy);
    }
    if (!reply.hasHeader("X-Content-Type-Options")) {
      reply.header("X-Content-Type-Options", "nosniff");
    }
    // The Gravatar proxy is the one route allowed to choose its own caching: a
    // response keyed by an address hash never changes, and `no-store` here
    // would re-fetch the same 96px image for every message that mentions the
    // sender. The route sets `public, max-age=…` on both the hit and the
    // negative answer, and `no-store` on every refusal.
    const isGravatarProxy = request.url.startsWith("/api/avatars/gravatar/");
    if (request.url.startsWith("/api/") && !isGravatarProxy) {
      // Note that this runs after every route handler, so it also overrides the
      // `Cache-Control` that GET /api/images/proxy sets for its cached images —
      // that header is currently unreachable, and re-reading a message re-fetches
      // through the proxy even though the bytes are already on disk. `no-store`
      // is the safer default to win: it keeps decrypted mail bodies out of the
      // HTTP cache. Revisit only alongside a decision to exempt that one route.
      reply.header("Cache-Control", "no-store");
      reply.header("Pragma", "no-cache");
    }
    return payload;
  });

  await app.register(cors, {
    origin: [
      `http://127.0.0.1:${config.port}`,
      `http://localhost:${config.port}`,
      "http://127.0.0.1:5173",
      "http://localhost:5173",
    ],
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  });
  notePhase("build:register-cors");

  app.addHook("onRequest", async (request, reply) => {
    if (!requiresLocalApiAccessToken(request)) return;
    if (localApiAccessToken) {
      if (hasMatchingLocalApiAccessToken(request.headers[localApiAccessHeader], localApiAccessToken)) return;
    } else if (isLoopbackRemoteAddress(request.socket.remoteAddress)) {
      // Browser development runs without a token. A loopback peer no longer
      // stands alone as the trust boundary — DNS rebinding can present one
      // from an attacker-controlled origin (see isTrustedTokenlessHost) — so
      // the Host header must also name one of this server's own loopback
      // authorities on the configured port.
      if (isTrustedTokenlessHost(request.headers.host, config.port)) return;
      // 403 rather than the 401 below: a missing token is recoverable (the
      // client can present the capability), but a foreign Host header marks
      // the request as a rebinding/spoofing attempt that no credential would
      // legitimize. The distinct code also keeps such attempts separable
      // from ordinary missing-token 401s in logs.
      return reply.code(403).send({
        ok: false,
        code: "local_api_forbidden_host",
        message: "本地服务拒绝了来自未授权来源的请求。",
      });
    }
    return reply.code(401).send({
      ok: false,
      code: "local_api_unauthorized",
      message: "本地服务请求未获授权。",
    });
  });

  // Last-resort net for handler failures that never got wrapped in a try/catch
  // (a new route, a forgotten await, an agent call outside its guard). Every
  // API failure the renderer sees is an `{ ok: false, code, message }` triple,
  // so a client can never receive Fastify's default `{ statusCode, error,
  // message }` shape — which, for a 500, also echoes the raw error message
  // (SQL text, file paths, provider responses) straight to the client.
  //
  // Boundaries, so nothing that already has a deliberate answer changes:
  // - A status the handler sent itself (401/403/404/400/422/…) never reaches
  //   this hook: `reply.send(...)` is a plain response, not an error.
  // - An error that already carries a 4xx status (Fastify's own content-type,
  //   body-size and route-validation errors) keeps Fastify's client-error
  //   semantics, including its exact body, by being handed back to the
  //   default handler. The agent routes' `agentFailure` mapping is unaffected
  //   for the same reason: it converts `AgentServiceError` into a `reply.send`
  //   inside the handler before anything can throw past it.
  // - Only 5xx and status-less failures are re-shaped here, with a fixed
  //   message that carries no internal detail. The stack and the original
  //   error stay in the server log.
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const statusCode = typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500;
    if (statusCode < 500) return reply.send(error);
    serverLog.error({ method: request.method, url: requestLogUrl(request), statusCode }, "Unhandled local API error", error);
    return reply.code(500).send({ ok: false, code: "internal_error", message: "本地服务处理请求时发生错误，请稍后重试。" });
  });

  // Startup request log: capture every request served during the first 60s
  // after boot (plus anything slow later) into the data directory. This shows
  // exactly which renderer API/static loads were slow and whether the server
  // event loop was contended while the window was booting.
  const startupRequestsStartedAt = Date.now();
  const startupRequestLogPath = path.join(path.dirname(config.databasePath), "startup-request-log.jsonl");
  // Kill switch for packaged installs that want no diagnostic file growth:
  // NAMI_MAIL_NO_STARTUP_LOG=1 skips all appends. Pruning is intentionally
  // NOT gated so an old oversized file is trimmed back even when appending
  // is disabled. The desktop host shares its process.env with the in-process
  // server, so one setting covers both logs.
  pruneStartupRequestLog(startupRequestLogPath);
  const startupRequestLogCleanupTimer = setInterval(
    () => pruneStartupRequestLog(startupRequestLogPath),
    startupRequestLogCleanupIntervalMs,
  );
  startupRequestLogCleanupTimer.unref();
  app.addHook("onClose", async () => {
    clearInterval(startupRequestLogCleanupTimer);
  });
  if (process.env.NAMI_MAIL_NO_STARTUP_LOG !== "1") {
    let startupRequestLogAppended = 0;
    app.addHook("onResponse", async (request, reply) => {
      if (startupRequestLogAppended >= startupRequestLogMaxLines) return;
      const elapsedMs = reply.elapsedTime;
      const elapsedSinceBoot = Date.now() - startupRequestsStartedAt;
      if (elapsedSinceBoot > 60_000 && elapsedMs < 25) return;
      startupRequestLogAppended += 1;
      try {
        appendFileSync(
          startupRequestLogPath,
          `${JSON.stringify({ t: new Date().toISOString(), bootMs: elapsedSinceBoot, ms: Math.round(elapsedMs), method: request.method, url: (request.url?.split("?")[0] ?? request.url ?? "").slice(0, 512) })}\n`,
          "utf8",
        );
      } catch {
        // Best-effort instrumentation; a read-only data dir must not break boot.
      }
    });
  }

  app.get("/api/health", async () => ({ ok: true, service: "nami-mail", time: new Date().toISOString() }));

  registerAgentRoutes(app, { context, agentService, memoryStore });
  registerChatGptPlanRoutes(app, { context, service: agentService?.chatGptPlanOAuth });
  registerAccountRoutes(app, { context, log: app.log });

  registerFilterRuleRoutes(app, { context, log: app.log });
  registerContactRoutes(app, { context, log: app.log });
  registerAvatarRoutes(app, { context, log: app.log });
  registerTemplateRoutes(app, { context, log: app.log });
  registerCalendarRoutes(app, { context, log: app.log });
  notePhase("build:register-core-routes");

  app.get("/api/providers", async () =>
    providerPresets.map((provider) => {
      const oauthProvider = oauthProviderFor(provider);
      return {
        ...providerInfo(provider),
        domains: provider.domains,
        oauthProvider: oauthProvider ?? null,
        oauthAvailable: Boolean(oauthProvider && context.oauthService?.isConfigured(oauthProvider)),
      };
    }),
  );

  registerEventsRoutes(app, { context, log: app.log });
  if (context.serverEvents) {
    const unbindVerificationEvents = bindVerificationMailEvents(context.db, context.serverEvents);
    app.addHook("onClose", async () => unbindVerificationEvents());
  }
  app.get("/api/mail/verification-notices", async () => ({ items: readVerificationMailNotices(context.db) }));

  registerSettingsRoutes(app, { context, log: app.log, agentService });

  registerOutboundAttachmentRoutes(app, { context, log: app.log });

  registerOAuthRoutes(app, { context, log: app.log });

  // Seed the app's starter templates idempotently on every startup. Existing
  // rows (edited or deleted by the user) are never overwritten.
  seedBuiltinTemplates(context.db, context.masterKey);

  registerMessageRoutes(app, { context, log: app.log, scheduler, scheduleSentVerification });

  registerTranslationRoutes(app, {
    context,
    agentService,
    translationServiceContainer,
    translationConfigurationStore,
    translationConfigurationManaged,
    translationAbortController,
  });

  registerBackupRoutes(app, { context, log: app.log });
  registerImagePolicyRoutes(app, context);
  registerPortableBackupRoutes(app, context);

  // Token-less means browser development, where any page the developer has open
  // can POST to loopback. A rebuild blocks the event loop for ~37s, so the
  // route is not registered at all there (404) instead of relying on the
  // host-header check to keep it safe.
  if (localApiAccessToken) registerMaintenanceRoutes(app, context);
  registerBatchJobRoutes(app, { context, scheduler });
  // The task layer's own read surface: `/api/tasks/:id` answers about a `tasks`
  // row. It sits beside `registerBatchJobRoutes` rather than replacing it because
  // that one is the *compatibility alias* -- it projects the same `tasks` rows
  // under the renderer's older job shape (`routes/batch-jobs.ts`) -- and not
  // because a second write layer survives: every write path this build mounts goes
  // through the task layer.
  registerTaskRoutes(app, { context });
  registerTaskRecoveryRoutes(app, context, scheduler);
  notePhase("build:register-remaining-routes");

  // Superseded, in place: this endpoint used to be a single statement with two
  // SUM(CASE ...) arms whose inbox test carried a correlated
  // `EXISTS (SELECT 1 FROM folders ...)`, and the comment here used to say the
  // two arms must stay summed. Both of its reasons were about *that* split --
  // which still ran the per-message folder lookup, only moved into a subquery
  // shell (hence cheaper to leave alone than to split), and whose `FROM messages
  // m` doubled as the anchor that made the whole statement return one row on an
  // empty mailbox. `mailboxBadges` removes the correlation instead of the shell
  // (277.52ms unread / 217.60ms total become one index seek per inbox folder,
  // measured in folder-counts.ts) and starts its counters at zero in JS, so an
  // empty mailbox still answers -- with 0, never NULL -- without needing a row
  // to hang the anchor on. `?accountId=` scopes the badges to one account, which
  // is what keeps a chip and the list beneath it measuring the same mail;
  // omitting it keeps the older whole-mailbox reading. See contract §4.5 and I4.
  app.get("/api/stats", async (request) => {
    // Read as a plain string, not through a schema: an absent or empty
    // `accountId` must mean "global", which is exactly what an unvalidated
    // query read gives, and the badges are parameterized either way.
    const accountId = (request.query as { accountId?: string }).accountId || undefined;
    return mailboxBadges(context.db, Date.now(), accountId);
  });

  const hasWebDist = fs.existsSync(config.webDistPath);
  if (hasWebDist) {
    await app.register(fastifyStatic, { root: config.webDistPath, wildcard: false });
  }
  notePhase("build:register-static");

  app.setNotFoundHandler(async (request, reply) => {
    const pathname = localApiPath(request);
    if (pathname === "/api" || pathname?.startsWith("/api/")) {
      return reply.code(404).send({ ok: false, message: "接口不存在。" });
    }
    if (hasWebDist) {
      return reply.type("text/html").sendFile("index.html");
    }
    return reply.code(404).send({ ok: false, message: "页面不存在。" });
  });

  scheduleMessageFtsDriftCheck(context);

  return app;
}

/**
 * How long the boot path is left alone before the search index is compared
 * with the message table: long enough for the first sync to finish, since
 * counting does not contend with it but reporting a half-synced mailbox would
 * be noise.
 */
const messageFtsDriftCheckDelayMs = 30_000;

/**
 * Compares the search index with the message table once per launch and warns.
 *
 * It deliberately does not repair. A rebuild is one synchronous transaction,
 * measured at 13.0s (DELETE FROM messages_fts) + 24.4s (re-insert) on a
 * 3,499-message mailbox: the event loop stops for the whole ~37s, the `-wal`
 * peaks at 195MB, and `page_count` grows by ~98MB permanently. Worse, a
 * mailbox with permanently undecryptable payloads can never reach parity —
 * those rows are skipped — so an unattended repair would rerun on every
 * launch. That failure shape is exactly a log line plus a manual decision, so
 * the only repair entry point is POST /api/maintenance/message-search/rebuild.
 *
 * The check is also off the synchronous boot path: `COUNT(DISTINCT message_id)`
 * over the FTS table measured ~2.6ms at 3,499 rows and ~37.5ms at 20,000,
 * growing linearly with the mailbox.
 */
function scheduleMessageFtsDriftCheck(context: RuntimeContext): void {
  const timer = setTimeout(() => {
    try {
      const drift = messageFtsDrift(context.db);
      if (!drift) return;
      // Both directions are named: a gap is messages search cannot see, while
      // extra rows are one message duplicated in every result list. Neither is
      // repaired here — see the comment above.
      const missing = drift.messages - drift.indexed;
      const duplicated = drift.rows - drift.indexed;
      serverLog.warn(
        drift,
        `Search index does not match the message table (${missing} message(s) with no index row, ${duplicated} duplicate index row(s)); POST /api/maintenance/message-search/rebuild if this persists`,
      );
    } catch (error) {
      // The database can already be closed (a test or a shutdown during the
      // window); the check must never surface as an unhandled rejection.
      serverLog.warn({}, "Search index drift check failed", error);
    }
  }, messageFtsDriftCheckDelayMs);
  timer.unref();
}
