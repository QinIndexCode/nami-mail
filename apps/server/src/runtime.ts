import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { migrateAccountCredentialStorage, migrateKnownProviderUsernameCredentials } from "./account-credentials.js";
import {
  AgentService,
  type AgentConfirmationResolution,
  type ExternalAgentToolInvocation,
} from "./agent-service.js";
import type { AgentResponseEnvelope, BrokerJsonValue, ExternalPairingSummary } from "@nami/agent-contracts";
import type { TrustedDesktopConfirmationVerifier } from "./agent/confirmations.js";
import type { ExternalConfirmationOptions } from "./agent/external-confirmation.js";
import { ImmutableGuiConfirmationStore } from "./agent/confirmations.js";
import { EncryptedAgentAuditStore } from "./agent/audit.js";
import { EncryptedAgentMemoryStore } from "./agent/memory.js";
import { EncryptedAutoReplyDecisionStore } from "./agent/auto-reply-decisions.js";
import { AutoReplyEngine, registerAutoReplyEngine, type AutoReplyUiEvent } from "./agent/auto-reply.js";
import { AccountLifecycleStore } from "./agent/lifecycle.js";
import { AgentMailChangeBridge } from "./agent/mail-change-bridge.js";
import { AgentMailStateEvents } from "./agent/mail-state-events.js";
import { SqliteMailApplicationService } from "./agent/sqlite-mail-application-service.js";
import { closeActiveEventStreams } from "./routes/events.js";

/**
 * Local web confirmation authority used when Electron does not inject a
 * desktop capability (plain browser / dev-server hosts). The capability is an
 * in-process Symbol that never crosses the HTTP boundary, mirroring the
 * desktop main process; the verifier only accepts a web-ui caller carrying it,
 * so a desktop authority never trusts a web caller and vice versa.
 */
const webConfirmationCapability = Symbol("nami-web-confirmation");
const webConfirmationVerifier: TrustedDesktopConfirmationVerifier = Object.freeze({
  verify: (input: unknown) => {
    if (!input || typeof input !== "object") return undefined;
    const candidate = input as {
      capability?: unknown;
      caller?: { kind?: unknown; interactive?: unknown };
      confirmationId?: unknown;
      requestId?: unknown;
      operation?: unknown;
    };
    if (
      candidate.capability !== webConfirmationCapability
      || candidate.caller?.kind !== "web-ui"
      || candidate.caller?.interactive !== true
      || typeof candidate.confirmationId !== "string"
      || typeof candidate.requestId !== "string"
      || (candidate.operation !== "record-decision" && candidate.operation !== "consume-approval")
    ) return undefined;
    return { principalId: "nami-web-main", surfaceId: "nami-web-browser" };
  },
});
import { applyAgentStoreSchema } from "./agent/schema.js";
import { AgentSourceEventOutbox } from "./agent/source-events.js";
import { buildApp } from "./app.js";
import { startCacheCleanupTimer } from "./image-proxy.js";
import { flushMeta } from "./image-cache-index.js";
import { config } from "./config.js";
import { loadOrCreateMasterKey } from "./crypto.js";
import { ensureDatabaseEncrypted } from "./database-encryption.js";
import { openDatabase, type DatabaseHandle } from "./db.js";
import { resolveBackupStorage } from "./portable-backup-storage.js";
import { PortableBackupService } from "./portable-backup.js";
import { ServerEventBus, emitAccountSynced, emitSettingsChanged } from "./events.js";
import { createIdleWatcher, type IdleWatcher } from "./idle.js";
import { serverLog, setServerLogger } from "./logging.js";
import { OAuthService } from "./oauth.js";
import { cleanupExpiredOutboundAttachments } from "./outbound-attachments.js";
import { hasStoredCustomBackground } from "./background-image.js";
import { getAppSettings, getSyncMessageLimit, updateAppSettings, type AppSettings, type AppSettingsPatch } from "./settings.js";
import { restoreScheduledSubmissionAttachments } from "./scheduled-send.js";
import { releaseDueSnoozedMessages } from "./snooze.js";
import { acceptFlagsTask, acceptMoveTask, acceptPreparedSendTask, type CommitTaskDeps, type MoveTaskDestination } from "./tasks/index.js";
import type { MessageFlagsPatch } from "./message-flags.js";
import { syncAccount, type NewInboxMessage } from "./sync.js";
import { clearAccountSyncState } from "./sync-locks.js";
import type { AccountRecord, RuntimeContext } from "./types.js";
import type { ProviderFactory } from "./provider/types.js";

export type RunningServer = {
  app: FastifyInstance;
  url: string;
  port: number;
  /** Present only for the Electron main-process runtime that supplied an opaque capability. */
  resolveAgentConfirmation?: (confirmationId: string, decision: "approve" | "reject") => Promise<AgentConfirmationResolution>;
  /**
   * A transport-free in-process bridge for the desktop Agent Broker. It is
   * deliberately absent from Fastify and cannot expose the renderer token.
   */
  invokeExternalAgentTool: (input: ExternalAgentToolInvocation) => Promise<AgentResponseEnvelope<BrokerJsonValue>>;
  /** Current account IDs captured into a newly approved external pairing. */
  listExternalPairingAccountIds: () => string[];
  /** Non-secret pairing summaries made available to the renderer settings panel. */
  listExternalPairings: () => readonly ExternalPairingSummary[] | Promise<readonly ExternalPairingSummary[]>;
  revokeExternalPairing: (clientId: string) => Promise<boolean> | boolean;
  getSettings: () => AppSettings;
  updateSettings: (patch: AppSettingsPatch) => AppSettings;
  close: () => Promise<void>;
};

export type ServerRuntimeOptions = {
  onNewInboxMessages?: (messages: NewInboxMessage[]) => void | Promise<void>;
  /** Fired for auto-reply drafts created and replies actually sent (desktop popup). */
  onAutoReplyEvent?: (event: AutoReplyUiEvent) => void;
  // Electron supplies a DPAPI-unwrapped copy directly in memory. The
  // command-line runtime intentionally keeps its file-backed development key.
  masterKey?: Buffer;
  /**
   * Desktop-only confirmation authority. This object is passed directly from
   * Electron main and intentionally never enters Fastify's runtime context.
   */
  desktopConfirmation?: Readonly<{
    capability: unknown;
    verifier: TrustedDesktopConfirmationVerifier;
  }>;
  /**
   * Desktop-only external confirmation bridge. Electron main injects a native
   * dialog so paired CLI/MCP write operations at the confirm level ask the
   * user for a visible decision. `--yes` or any CLI flag cannot bypass it.
   */
  externalConfirmation?: ExternalConfirmationOptions["externalConfirmation"];
  /**
   * Desktop-injected pairing summaries for the renderer's external access
   * panel. Absent in browser-only and test hosts, whose API then reports an
   * empty list.
   */
  listExternalPairings?: () => readonly ExternalPairingSummary[] | Promise<readonly ExternalPairingSummary[]>;
  revokeExternalPairing?: (clientId: string) => Promise<boolean> | boolean;
  /**
   * Desktop-only loopback capability, passed explicitly instead of through
   * process.env so spawned child processes can never inherit it. Browser
   * development hosts omit it and fall back to the unset-token loopback rule.
   */
  localApiAccessToken?: string;
  /**
   * Desktop-only startup instrumentation. Fired for each measured phase inside
   * startServer so the desktop can fold server-side timings into its own
   * startup-timings.json. Elapsed is measured from startServer entry.
   */
  onStartupTiming?: (stage: string, elapsedMs: number) => void;
  /**
   * Fired whenever app settings are persisted, whichever path made the change
   * (the settings route, the Agent settings tool, or this runtime's own
   * updateSettings). The desktop host runs the service in a separate process
   * and mirrors settings into a synchronous cache for native menus and
   * notifications, so it needs to hear about changes it did not initiate.
   *
   * Implemented as a bus subscription, which is the one funnel every settings
   * write already goes through.
   */
  onSettingsChanged?: () => void;
  /**
   * Replaces ImapFlow/Nodemailer construction for this process (architecture
   * contract §4.4). Absent in every current host, which keeps the real factory;
   * a test or embedded runtime passes a fake to run the mail paths offline.
   */
  providers?: ProviderFactory;
};

export type SyncScheduler = {
  reschedule: () => void;
  close: () => Promise<void>;
};

export type SyncSchedulerOptions = {
  getIntervalSeconds: () => number;
  sync: () => Promise<void>;
  onError?: (error: unknown) => void;
};

export const MICROSOFT_OAUTH_CALLBACK_PATH = "/api/oauth/microsoft/callback";

function sendBridgeResponse(response: ServerResponse, statusCode: number, body: string): void {
  response.statusCode = statusCode;
  response.setHeader("content-type", "text/plain; charset=utf-8");
  response.setHeader("content-length", Buffer.byteLength(body));
  response.end(body);
}

function copyCallbackResponseHeaders(response: ServerResponse, headers: OutgoingHttpHeaders): void {
  for (const name of ["content-type", "content-security-policy", "cache-control", "content-length"] as const) {
    const value = headers[name];
    if (value !== undefined) response.setHeader(name, value);
  }
}

async function forwardMicrosoftOAuthCallback(
  app: FastifyInstance,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "GET") {
    response.setHeader("allow", "GET");
    sendBridgeResponse(response, 405, "Method Not Allowed");
    return;
  }

  const rawUrl = request.url;
  if (!rawUrl || !rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
    sendBridgeResponse(response, 404, "Not Found");
    return;
  }

  let callbackUrl: URL;
  try {
    callbackUrl = new URL(rawUrl, "http://localhost");
  } catch {
    sendBridgeResponse(response, 404, "Not Found");
    return;
  }
  if (callbackUrl.pathname !== MICROSOFT_OAUTH_CALLBACK_PATH) {
    sendBridgeResponse(response, 404, "Not Found");
    return;
  }

  try {
    // The browser-provided Host is intentionally discarded. Fastify receives
    // only the fixed callback path and query string, and builds its callback
    // URL from the runtime-owned localhost origin.
    const delegated = await app.inject({
      method: "GET",
      url: `${MICROSOFT_OAUTH_CALLBACK_PATH}${callbackUrl.search}`,
    });
    response.statusCode = delegated.statusCode;
    copyCallbackResponseHeaders(response, delegated.headers);
    response.end(delegated.body);
  } catch (error) {
    app.log.warn({ error }, "Microsoft OAuth callback bridge failed");
    sendBridgeResponse(response, 502, "OAuth callback unavailable");
  }
}

function listenOnIpv6Loopback(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      server.off("error", onError);
      server.off("listening", onListening);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onListening = () => {
      cleanup();
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen({ host: "::1", ipv6Only: true, port });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export async function createMicrosoftOAuthCallbackBridge(app: FastifyInstance, port: number): Promise<Server> {
  const bridge = createServer((request, response) => {
    void forwardMicrosoftOAuthCallback(app, request, response);
  });
  await listenOnIpv6Loopback(bridge, port);
  return bridge;
}

export async function closeMicrosoftOAuthCallbackBridge(bridge: Server | undefined): Promise<void> {
  if (!bridge?.listening) return;
  try {
    bridge.closeIdleConnections?.();
    bridge.closeAllConnections?.();
  } catch {
    // Best-effort connection close during shutdown.
  }
  await new Promise<void>((resolve, reject) => {
    bridge.close((error) => {
      if (!error || (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING") {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

/**
 * Schedules the next pass only after the current pass completes. This avoids
 * overlapping IMAP work and lets a settings update replace the pending delay.
 */
export function createSyncScheduler(options: SyncSchedulerOptions): SyncScheduler {
  let timer: NodeJS.Timeout | undefined;
  let activeSync: Promise<void> | undefined;
  let closed = false;

  const scheduleNext = () => {
    if (closed || activeSync || timer) return;
    const seconds = Math.max(1, Math.floor(options.getIntervalSeconds()));
    timer = setTimeout(() => {
      timer = undefined;
      runSync();
    }, seconds * 1_000);
    timer.unref?.();
  };

  const runSync = () => {
    if (closed || activeSync) return;
    const currentSync = Promise.resolve()
      .then(() => options.sync())
      .catch((error) => {
        try {
          options.onError?.(error);
        } catch {
          // Error reporting must not strand shutdown with an unsettled sync.
        }
      });
    activeSync = currentSync;
    void currentSync.then(() => {
      if (activeSync === currentSync) activeSync = undefined;
      scheduleNext();
    });
  };

  const reschedule = () => {
    if (closed) return;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!activeSync) scheduleNext();
  };

  scheduleNext();
  return {
    reschedule,
    close: async () => {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      // A running poll pass performs network IMAP work and must not delay
      // shutdown: give it a short grace window, then stop waiting. The pass
      // re-checks `closed` before any new work and its DB writes are
      // transactional, so abandoning the wait is safe for the final close().
      if (activeSync) {
        await Promise.race([
          activeSync,
          new Promise<void>((resolve) => {
            const grace = setTimeout(resolve, 750);
            grace.unref?.();
          }),
        ]);
      }
    },
  };
}

export async function startServer(options: ServerRuntimeOptions = {}): Promise<RunningServer> {
  let db: DatabaseHandle | undefined;
  let app: FastifyInstance | undefined;
  let scheduler: SyncScheduler | undefined;
  let idleWatcher: IdleWatcher | undefined;
  let microsoftOAuthCallbackBridge: Server | undefined;
  let closePromise: Promise<void> | undefined;
  let masterKey: Buffer | undefined;
  let hostKey: Buffer | undefined;
  let agentService: AgentService | undefined;
  let autoReplyEngine: AutoReplyEngine | undefined;
  const translationAbortController = new AbortController();
  // Shutdown signal for the runtime's own sync passes (poll + IDLE). Aborting
  // it makes an in-flight pass unwind through SyncAbortedError instead of
  // holding the socket open until the whole mailbox is read.
  const syncAbortController = new AbortController();
  // Startup instrumentation: fold per-phase timings into the desktop's
  // startup-timings.json via onStartupTiming (if provided).
  const startupPhaseStart = performance.now();
  const noteStartupPhase = (stage: string): void => {
    options.onStartupTiming?.(stage, Math.round(performance.now() - startupPhaseStart));
  };

  try {
    const hostMasterKey = options.masterKey ? Buffer.from(options.masterKey) : loadOrCreateMasterKey(config.masterKeyPath);
    hostKey = hostMasterKey;
    const storage = resolveBackupStorage(config.databasePath, hostMasterKey);
    const runtimeMasterKey = storage.masterKey;
    if (runtimeMasterKey.length !== 32) throw new Error("Master key must be exactly 32 bytes.");
    masterKey = runtimeMasterKey;
    // The store is sealed before it is opened, never after: the conversion
    // rewrites the file, so no connection may hold a handle on it yet. This is
    // also why the key is resolved ahead of `openDatabase` -- opening without it
    // would read the encrypted pages as garbage.
    const encryptionOutcome = ensureDatabaseEncrypted(storage.databasePath, runtimeMasterKey);
    if (encryptionOutcome.status === "recovered") {
      // Loud on purpose: this only happens after a conversion crashed with the
      // plaintext original already destroyed, and the user should know the store
      // they are looking at is the copy that survived.
      serverLog.warn(
        { ...encryptionOutcome },
        "Nami Mail adopted the sealed store left by an interrupted encryption conversion",
      );
    }
    if (encryptionOutcome.status === "quarantined") {
      // Louder by comparison: the surviving copy of an interrupted conversion
      // would not open with this key, so it was preserved beside the store (the
      // `.unreadable` file) instead of deleted, and the app is starting on a
      // fresh, empty database. Only the master key that sealed the copy (or a
      // backup of the whole data directory from before the key change) can
      // recover it -- staying quiet here would look exactly like data loss.
      serverLog.warn(
        { status: encryptionOutcome.status },
        "Nami Mail could not open the surviving database copy with the current master key; it was preserved beside the new store and the app starts empty",
      );
    }
    const database = openDatabase(storage.databasePath, { encryptionKey: runtimeMasterKey });
    db = database;
    noteStartupPhase("server:open-database");
    // Legacy credentials are rewrapped before OAuth, sync scheduling, Fastify
    // routes, or any mail client can initiate a network connection.
    migrateAccountCredentialStorage(database, runtimeMasterKey);
    migrateKnownProviderUsernameCredentials(database, runtimeMasterKey);
    applyAgentStoreSchema(database);
    noteStartupPhase("server:migrations");
    // The settings tool needs to broadcast changes over SSE and decide whether
    // a "custom" background preset is selectable, so the bus and the background
    // directory are resolved before the Agent service is constructed.
    const serverEvents = new ServerEventBus();
    if (options.onSettingsChanged) {
      const onSettingsChanged = options.onSettingsChanged;
      serverEvents.subscribe((event) => {
        if (event.type === "settings.changed") onSettingsChanged();
      });
    }
    const backgroundDirectory = path.join(path.dirname(storage.databasePath), "backgrounds");
    const outboundDirectory = path.join(path.dirname(storage.databasePath), "outbound-attachments");
    const agentLifecycle = new AccountLifecycleStore(database, runtimeMasterKey);
    const agentSourceEvents = new AgentSourceEventOutbox(database, runtimeMasterKey, agentLifecycle);
    const agentMailEvents = new AgentMailStateEvents(runtimeMasterKey, agentLifecycle, agentSourceEvents);
    // An Agent write commits mail rows on behalf of a client that is not the
    // browser, so the browser has no local optimistic state to show and no way
    // to hear about it before the next poll. The bridge forwards the sink calls
    // unchanged and emits a coalesced `mail-changed` after the commit.
    const agentMailChanges = new AgentMailChangeBridge(agentMailEvents, serverEvents);
    const oauthService = new OAuthService(database, runtimeMasterKey);
    // `buildApp` constructs the scheduler, which is after this service because
    // the Agent needs its mail application at construction time. The closure is
    // the seam: it reads the deps once `onTaskSchedulerReady` has handed them
    // over, and refuses before that instead of falling back to inline SMTP.
    let taskDeps: CommitTaskDeps | undefined;
    const mailApplication = new SqliteMailApplicationService({
      db: database,
      masterKey: runtimeMasterKey,
      oauthService,
      agentMailEvents: agentMailChanges,
      syncMessageLimit: getSyncMessageLimit(database),
      outboundAttachmentDirectory: outboundDirectory,
      acceptPreparedSend: (input) => {
        if (!taskDeps) throw new Error("Agent submissions cannot be accepted before the task scheduler is built.");
        return acceptPreparedSendTask(taskDeps, input);
      },
      acceptFlags: (input: { messageIds: readonly string[]; patch: MessageFlagsPatch }) => {
        if (!taskDeps) throw new Error("Agent flag writes cannot be accepted before the task scheduler is built.");
        return acceptFlagsTask(
          {
            db: taskDeps.db,
            masterKey: taskDeps.masterKey,
            scheduler: taskDeps.scheduler,
            agentEvents: agentMailChanges,
          },
          input,
        );
      },
      acceptMove: (input: { messageIds: readonly string[]; destination: MoveTaskDestination }) => {
        if (!taskDeps) throw new Error("Agent moves cannot be accepted before the task scheduler is built.");
        return acceptMoveTask(taskDeps, input);
      },
    });
    noteStartupPhase("server:mail-application");
    agentService = new AgentService({
      db: database,
      masterKey: runtimeMasterKey,
      lifecycle: agentLifecycle,
      sourceEvents: agentSourceEvents,
      mailApplication,
      hasCustomBackground: (filename) => hasStoredCustomBackground({ backgroundDirectory }, filename),
      onSettingsChanged: () => emitSettingsChanged(serverEvents),
      ...(options.desktopConfirmation ? { desktopConfirmation: options.desktopConfirmation } : {}),
      ...(options.externalConfirmation ? { externalConfirmation: options.externalConfirmation } : {}),
      ...(options.listExternalPairings ? { listExternalPairings: options.listExternalPairings } : {}),
    });
    noteStartupPhase("server:agent-service-construct");
    agentService.start();
    noteStartupPhase("server:agent-service-start");
    const autoReplyConfirmationAuthority = options.desktopConfirmation ?? {
      capability: webConfirmationCapability,
      verifier: webConfirmationVerifier,
    };
    autoReplyEngine = new AutoReplyEngine({
      db: database,
      masterKey: runtimeMasterKey,
      evaluate: (input) => agentService!.evaluateAutoReply(input),
      mail: mailApplication,
      audit: new EncryptedAgentAuditStore(database, runtimeMasterKey, agentLifecycle),
      memory: new EncryptedAgentMemoryStore(database, runtimeMasterKey),
      decisions: new EncryptedAutoReplyDecisionStore(database, runtimeMasterKey),
      confirmationStore: new ImmutableGuiConfirmationStore(
        database,
        runtimeMasterKey,
        agentLifecycle,
        undefined,
        autoReplyConfirmationAuthority.verifier,
      ),
      ...(options.desktopConfirmation
        ? { desktopConfirmation: options.desktopConfirmation }
        : { webConfirmation: { capability: webConfirmationCapability } }),
      onEvent: options.onAutoReplyEvent,
    });
    registerAutoReplyEngine(autoReplyEngine);
    noteStartupPhase("server:auto-reply-engine");
    try {
      // Scheduled tasks parked before park-time linking existed may have
      // lost their attachment link rows; rebuild them before the stale
      // cleanup can take the still-referenced uploads.
      const restored = restoreScheduledSubmissionAttachments(database, runtimeMasterKey);
      if (restored.restored || restored.failed) {
        serverLog.info({ ...restored }, "Nami Mail restored scheduled send attachments");
      }
    } catch (error) {
      serverLog.warn({}, "Nami Mail could not restore scheduled send attachments", error);
    }
    try {
      cleanupExpiredOutboundAttachments(database, outboundDirectory);
    } catch (error) {
      serverLog.warn({}, "Nami Mail could not clean stale outbound attachments", error);
    }
    const broadcastNewInboxMessages = (messages: NewInboxMessage[]) => {
      if (!messages.length) return;
      const byAccount = new Map<string, NewInboxMessage[]>();
      for (const message of messages) {
        const group = byAccount.get(message.accountId) ?? [];
        group.push(message);
        byAccount.set(message.accountId, group);
      }
      for (const [accountId, accountMessages] of byAccount) {
        serverEvents.emit({
          type: "mail.received",
          payload: { accountId, count: accountMessages.length, messages: accountMessages },
        });
      }
    };
    const broadcastSyncedAccounts = (accounts: AccountRecord[], results: PromiseSettledResult<{ synced: number; folders: number; failedFolders: number; newInboxMessages: NewInboxMessage[] }>[]) => {
      for (let i = 0; i < accounts.length; i += 1) {
        const account = accounts[i];
        if (!account || results[i]?.status !== "fulfilled") continue;
        emitAccountSynced(database, serverEvents, account.id);
      }
    };
    const syncAll = async () => {
      // Keep the live watcher in step with the account list; new accounts get
      // an IDLE connection on the next pass, removed ones are dropped.
      if (getAppSettings(database).realtimePushEnabled) {
        await idleWatcher?.ensureAccounts();
      }
      const accounts = database.prepare("SELECT * FROM accounts ORDER BY created_at").all() as AccountRecord[];
      const results = await Promise.allSettled(
        accounts.map((account) => syncAccount(
          database,
          runtimeMasterKey,
          account.id,
          getSyncMessageLimit(database),
          oauthService,
          agentMailEvents,
          syncAbortController.signal,
        )),
      );
      const newInboxMessages = results.flatMap((result) => result.status === "fulfilled" ? result.value.newInboxMessages : []);
      // Snoozes whose time arrived return to the Inbox and join the same
      // notification pipeline as newly synced messages.
      try {
        newInboxMessages.push(...releaseDueSnoozedMessages(database, runtimeMasterKey));
      } catch (error) {
        // `fastify` is declared after this closure: logging through serverLog
        // (and, for the error itself, under `err`) keeps a pass that runs during
        // construction from hitting the temporal dead zone.
        serverLog.warn({}, "Could not release due snoozed messages", error);
      }
      if (newInboxMessages.length && options.onNewInboxMessages) {
        try {
          await options.onNewInboxMessages(newInboxMessages);
        } catch (error) {
          serverLog.warn({}, "New-mail notification callback failed", error);
        }
      }
      broadcastNewInboxMessages(newInboxMessages);
      broadcastSyncedAccounts(accounts, results);
    };

    idleWatcher = createIdleWatcher({
      db: database,
      masterKey: runtimeMasterKey,
      accessTokenProvider: oauthService,
      // A reported INBOX change runs the account through the same pipeline as
      // a poll pass (re-entrancy guarded by syncAccount), so notifications,
      // rules, and SSE all stay in one code path.
      onChange: (accountId) => {
        void (async () => {
          try {
            const result = await syncAccount(database, runtimeMasterKey, accountId, getSyncMessageLimit(database), oauthService, agentMailEvents, syncAbortController.signal);
            if (result.newInboxMessages.length) {
              if (options.onNewInboxMessages) {
                await options.onNewInboxMessages(result.newInboxMessages);
              }
              broadcastNewInboxMessages(result.newInboxMessages);
            }
            emitAccountSynced(database, serverEvents, accountId);
          } catch (error) {
            serverLog.warn({ accountId }, "IDLE-triggered mailbox sync failed", error);
          }
        })();
      },
      log: { warn: (message, meta) => serverLog.warn(meta ?? {}, message) },
    });

    const runtimeContext: RuntimeContext = {
      portableBackup: new PortableBackupService({ db: database, masterKey: runtimeMasterKey, hostKey: hostMasterKey,
        originalDatabasePath: config.databasePath, backgroundDirectory, outboundDirectory }),
      db: database,
      masterKey: runtimeMasterKey,
      agentMailEvents,
      agentLifecycle,
      agentSourceEvents,
      agentService,
      backgroundDirectory,
      outboundAttachmentDirectory: outboundDirectory,
      onRefreshIntervalChanged: () => scheduler?.reschedule(),
      onAccountDeleted: async (accountId: string) => {
        clearAccountSyncState(accountId);
        await idleWatcher?.stopAccount(accountId).catch(() => undefined);
      },
      oauthService,
      serverEvents,
      // Same object the runtime's own poll and IDLE passes receive: aborting
      // it in close() also unwinds the fire-and-forget syncs the routes start.
      syncShutdownSignal: syncAbortController.signal,
      onRealtimePushChanged: (enabled) => {
        if (enabled) void idleWatcher?.ensureAccounts();
        else void idleWatcher?.close();
      },
      // The scheduler's `snooze` runner releases a message the same way the sync
      // pass's reconciliation does; sharing `broadcastNewInboxMessages` keeps the
      // renderer's toast/badge path identical for both.
      onSnoozeReleased: async (message: NewInboxMessage) => {
        if (options.onNewInboxMessages) {
          try {
            await options.onNewInboxMessages([message]);
          } catch (error) {
            serverLog.warn({ accountId: message.accountId }, "Snooze release notification failed", error);
          }
        }
        broadcastNewInboxMessages([message]);
      },
      ...(options.listExternalPairings ? { listExternalPairings: options.listExternalPairings } : {}),
      ...(options.revokeExternalPairing ? { revokeExternalPairing: options.revokeExternalPairing } : {}),
      ...(options.providers ? { providers: options.providers } : {}),
    };
    const fastify = await buildApp(runtimeContext, {
      localApiAccessToken: options.localApiAccessToken?.trim() || config.localApiAccessToken || undefined,
      translationAbortSignal: translationAbortController.signal,
      onStartupTiming: options.onStartupTiming,
      onTaskSchedulerReady: (scheduler) => {
        taskDeps = { db: database, masterKey: runtimeMasterKey, scheduler };
      },
    });
    autoReplyEngine.start();
    app = fastify;
    // Background modules log through the facade; from here on their lines carry
    // the same pid/level shape as request logs instead of plain console output.
    setServerLogger(fastify.log);
    noteStartupPhase("server:build-app");

    scheduler = createSyncScheduler({
      getIntervalSeconds: () => getAppSettings(database).refreshIntervalSeconds,
      sync: syncAll,
      onError: (error) => fastify.log.error({ error }, "Background mailbox sync failed"),
    });

    await fastify.listen({ host: config.host, port: config.port });
    noteStartupPhase("server:listen");
    // Defer the initial image-cache directory walk slightly after listen() so
    // the local HTTP service can serve the renderer immediately on startup.
    let cacheCleanupDeferred: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      cacheCleanupDeferred = undefined;
      startCacheCleanupTimer(runtimeMasterKey);
    }, 1_500);
    cacheCleanupDeferred.unref?.();
    const address = fastify.server.address();
    if (!address || typeof address === "string") {
      throw new Error("Nami Mail local service did not provide a TCP address.");
    }

    const port = (address as AddressInfo).port;
    if (oauthService.isConfigured("microsoft")) {
      try {
        microsoftOAuthCallbackBridge = await createMicrosoftOAuthCallbackBridge(fastify, port);
        runtimeContext.microsoftOAuthCallbackOrigin = `http://localhost:${port}`;
      } catch (error) {
        runtimeContext.microsoftOAuthCallbackUnavailable = "Microsoft 安全登录暂不可用：无法启动本机 IPv6 授权回调。请确认 IPv6 回环可用后重试。";
        fastify.log.warn({ error }, "Microsoft OAuth callback bridge unavailable");
      }
    }
    noteStartupPhase("server:startServer-complete");

    const close = () => {
      closePromise ??= (async () => {
        if (cacheCleanupDeferred) clearTimeout(cacheCleanupDeferred);
        translationAbortController.abort();
        syncAbortController.abort();
        // Stop routing background logs into an app that is being torn down; the
        // facade falls back to stderr for anything that still reports.
        setServerLogger(undefined);
        try {
          closeActiveEventStreams();
          try {
            fastify.server.closeAllConnections?.();
          } catch {
            // Ignore socket close errors during teardown
          }
          await Promise.all([
            closeMicrosoftOAuthCallbackBridge(microsoftOAuthCallbackBridge),
            scheduler?.close(),
            idleWatcher?.close(),
            fastify.close(),
            agentService?.close(),
          ]);
        } finally {
          autoReplyEngine?.close();
          registerAutoReplyEngine(undefined);
          // Persist the image-cache index before the process goes away. Its
          // in-memory recency updates are written back lazily, so without
          // this an orderly quit would drop them; a no-op when nothing is
          // pending, and it cannot throw past here because the cache index
          // is rebuildable — `listUnindexedFiles` reclaims whatever it does
          // not describe on the next start.
          try {
            flushMeta(runtimeMasterKey);
          } catch (error) {
            serverLog.warn({ error }, "Image cache index could not be written back on shutdown");
          }
          database.close();
          masterKey?.fill(0);
          hostKey?.fill(0);
        }
      })();
      return closePromise;
    };

    return {
      app: fastify,
      url: `http://${config.host}:${port}`,
      port,
      invokeExternalAgentTool: (input: ExternalAgentToolInvocation) => agentService!.invokeExternalTool(input),
      listExternalPairingAccountIds: () => agentService!.listExternalPairingAccountIds(),
      listExternalPairings: () => options.listExternalPairings?.() ?? [],
      revokeExternalPairing: (clientId: string) => options.revokeExternalPairing?.(clientId) ?? false,
      getSettings: () => getAppSettings(database),
      updateSettings: (patch) => updateAppSettings(database, patch),
      ...(options.desktopConfirmation ? {
        resolveAgentConfirmation: async (confirmationId: string, decision: "approve" | "reject") => {
          // Auto-reply confirmations live outside conversation runs; resolve
          // those first, then fall back to the conversational desktop path.
          const engineResolution = autoReplyEngine?.resolveConfirmation(confirmationId, decision);
          if (engineResolution && "ok" in engineResolution) return { ok: engineResolution.ok };
          return agentService!.resolveDesktopConfirmation(confirmationId, decision);
        },
      } : {}),
      close,
    };
  } catch (error) {
    translationAbortController.abort();
    // A start that failed after the scheduler was created can still have a
    // pass in flight; the database it writes to is about to close.
    syncAbortController.abort();
    closeActiveEventStreams();
    try {
      app?.server.closeAllConnections?.();
    } catch {
      // Ignore
    }
    await closeMicrosoftOAuthCallbackBridge(microsoftOAuthCallbackBridge).catch(() => undefined);
    await scheduler?.close();
    await idleWatcher?.close();
    await agentService?.close();
    autoReplyEngine?.close();
    registerAutoReplyEngine(undefined);
    if (app) await app.close().catch(() => undefined);
    db?.close();
    masterKey?.fill(0);
    hostKey?.fill(0);
    throw error;
  }
}
