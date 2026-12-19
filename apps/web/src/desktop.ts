import { externalPairingPromptSchema, type ExternalPairingPrompt } from "@nami/agent-contracts";
import { translate, type Translate } from "./i18n";

export type DesktopMailNotice = {
  id: string;
  subject: string;
  fromName: string;
  fromAddress: string;
  count: number;
  shouldAlert: boolean;
};

export type DesktopAutoReplyNotice =
  | {
    kind: "pending";
    confirmationId: string;
    requestId: string;
    accountId: string;
    messageId: string;
    subject: string;
    fromName: string;
    fromAddress: string;
    sensitive: boolean;
    createdAt: string;
    expiresAt: string;
    replyPreview: string;
  }
  | {
    kind: "sent";
    messageId: string;
    accountId: string;
    subject: string;
    toName: string;
    toAddress: string;
    replyPreview: string;
  };

type NativeNotification = {
  title: string;
  body: string;
  silent: boolean;
};

const updatePhases = [
  "unavailable",
  "idle",
  "checking",
  "up-to-date",
  "available",
  "downloading",
  "ready",
  "error",
] as const;

const updateSuppressions = ["none", "skipped", "snoozed"] as const;

const updateReasons = [
  "initializing",
  "disabled",
  "unpackaged",
  "platformUnsupported",
  "sourceUnconfigured",
  "trustUnavailable",
  "trustDisabledByBuild",
  "scheduled",
  "checking",
  "upToDate",
  "releaseAvailable",
  "downloading",
  "downloadReady",
  "network",
  "tls",
  "releaseUnavailable",
  "rateLimited",
  "signatureInvalid",
  "integrityInvalid",
  "archiveIntegrityInvalid",
  "mailDataBusy",
  "installerNotStarted",
  "installResult",
  "installNotApplied",
  "storageInsufficient",
  "unknown",
] as const;

const updateInstallStages = [
  "wait",
  "verify-archive",
  "extract",
  "verify-installer",
  "install",
  "cleanup",
  "restart",
] as const;

const updateSnapshotKeys = new Set([
  "schemaVersion",
  "phase",
  "currentVersion",
  "targetVersion",
  "percent",
  "checkedAt",
  "suppression",
  "remindAt",
  "reason",
  "args",
]);
const updateSnapshotArgumentKeys = new Set(["installStage", "cleanupComplete"]);
const updateInstallResultKeys = new Set(["accepted", "snapshot"]);
const agentConfirmationIdentifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const agentConfirmationDecisions = ["approve", "reject"] as const;
const agentConfirmationResultKeys = new Set(["confirmationId", "decision", "ok"]);
const autoReplyPendingKeys = new Set([
  "kind",
  "confirmationId",
  "requestId",
  "accountId",
  "messageId",
  "subject",
  "fromName",
  "fromAddress",
  "sensitive",
  "createdAt",
  "expiresAt",
  "replyPreview",
]);
const autoReplySentKeys = new Set([
  "kind",
  "messageId",
  "accountId",
  "subject",
  "toName",
  "toAddress",
  "replyPreview",
]);

export type DesktopUpdatePhase = typeof updatePhases[number];
export type DesktopUpdateSuppression = typeof updateSuppressions[number];
export type DesktopUpdateReason = typeof updateReasons[number];
export type DesktopUpdateInstallStage = typeof updateInstallStages[number];

export type DesktopUpdateSnapshotArgs = {
  installStage?: DesktopUpdateInstallStage;
  cleanupComplete?: boolean;
};

export type DesktopUpdateSnapshot = {
  schemaVersion: 2;
  phase: DesktopUpdatePhase;
  currentVersion: string;
  targetVersion: string | null;
  percent: number | null;
  checkedAt: string | null;
  suppression: DesktopUpdateSuppression;
  remindAt: string | null;
  reason: DesktopUpdateReason;
  args: DesktopUpdateSnapshotArgs;
};

export type DesktopUpdateInstallResult = {
  accepted: boolean;
  snapshot?: DesktopUpdateSnapshot;
};

export type DesktopAgentConfirmationDecision = typeof agentConfirmationDecisions[number];

export type DesktopAgentConfirmationResult = {
  confirmationId: string;
  decision: DesktopAgentConfirmationDecision;
  ok: boolean;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnlyKeys(value: Record<string, unknown>, allowedKeys: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowedKeys.has(key)) && Object.getOwnPropertySymbols(value).length === 0;
}

function hasAllKeys(value: Record<string, unknown>, requiredKeys: ReadonlySet<string>): boolean {
  return [...requiredKeys].every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNullableNonBlankString(value: unknown): value is string | null {
  return value === null || isNonBlankString(value);
}

function isAllowedValue<T extends string>(value: unknown, allowedValues: readonly T[]): value is T {
  return typeof value === "string" && (allowedValues as readonly string[]).includes(value);
}

function normalizeUpdateSnapshotArgs(value: unknown): DesktopUpdateSnapshotArgs | undefined {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, updateSnapshotArgumentKeys)) return undefined;
  const installStage = value.installStage;
  const cleanupComplete = value.cleanupComplete;
  if (installStage !== undefined && !isAllowedValue(installStage, updateInstallStages)) return undefined;
  if (cleanupComplete !== undefined && typeof cleanupComplete !== "boolean") return undefined;
  return {
    ...(installStage ? { installStage } : {}),
    ...(cleanupComplete === undefined ? {} : { cleanupComplete }),
  };
}

export function normalizeDesktopUpdateSnapshot(value: unknown): DesktopUpdateSnapshot | undefined {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, updateSnapshotKeys) || !hasAllKeys(value, updateSnapshotKeys)) return undefined;
  if (value.schemaVersion !== 2
    || !isAllowedValue(value.phase, updatePhases)
    || !isNonBlankString(value.currentVersion)
    || !isNullableNonBlankString(value.targetVersion)
    || (value.percent !== null && (typeof value.percent !== "number" || !Number.isFinite(value.percent) || value.percent < 0 || value.percent > 100))
    || !isNullableNonBlankString(value.checkedAt)
    || !isAllowedValue(value.suppression, updateSuppressions)
    || !isNullableNonBlankString(value.remindAt)
    || !isAllowedValue(value.reason, updateReasons)) {
    return undefined;
  }
  const args = normalizeUpdateSnapshotArgs(value.args);
  if (!args) return undefined;
  return {
    schemaVersion: 2,
    phase: value.phase,
    currentVersion: value.currentVersion,
    targetVersion: value.targetVersion,
    percent: value.percent,
    checkedAt: value.checkedAt,
    suppression: value.suppression,
    remindAt: value.remindAt,
    reason: value.reason,
    args,
  };
}

function requireDesktopUpdateSnapshot(value: unknown): DesktopUpdateSnapshot {
  const snapshot = normalizeDesktopUpdateSnapshot(value);
  if (!snapshot) throw new Error("Invalid desktop updater response.");
  return snapshot;
}

export function normalizeDesktopUpdateInstallResult(value: unknown): DesktopUpdateInstallResult {
  if (!isPlainRecord(value)
    || !hasOnlyKeys(value, updateInstallResultKeys)
    || !Object.prototype.hasOwnProperty.call(value, "accepted")
    || typeof value.accepted !== "boolean") {
    return { accepted: false };
  }
  if (!Object.prototype.hasOwnProperty.call(value, "snapshot")) return { accepted: false };
  const snapshot = normalizeDesktopUpdateSnapshot(value.snapshot);
  return snapshot ? { accepted: value.accepted, snapshot } : { accepted: false };
}

export function normalizeDesktopAgentConfirmationResult(value: unknown): DesktopAgentConfirmationResult | undefined {
  if (!isPlainRecord(value)
    || !hasOnlyKeys(value, agentConfirmationResultKeys)
    || !hasAllKeys(value, agentConfirmationResultKeys)
    || typeof value.confirmationId !== "string"
    || !agentConfirmationIdentifierPattern.test(value.confirmationId)
    || !isAllowedValue(value.decision, agentConfirmationDecisions)
    || typeof value.ok !== "boolean") {
    return undefined;
  }
  return {
    confirmationId: value.confirmationId,
    decision: value.decision,
    ok: value.ok,
  };
}

export function normalizeDesktopAutoReplyNotice(value: unknown): DesktopAutoReplyNotice | undefined {
  if (!isPlainRecord(value) || !isNonBlankString(value.kind)) return undefined;
  if (value.kind === "pending") {
    if (!hasOnlyKeys(value, autoReplyPendingKeys)
      || !hasAllKeys(value, autoReplyPendingKeys)
      || typeof value.confirmationId !== "string"
      || !agentConfirmationIdentifierPattern.test(value.confirmationId)
      || !isNonBlankString(value.requestId)
      || !isNonBlankString(value.accountId)
      || !isNonBlankString(value.messageId)
      || typeof value.subject !== "string"
      || typeof value.fromName !== "string"
      || !isNonBlankString(value.fromAddress)
      || typeof value.sensitive !== "boolean"
      || !isNonBlankString(value.createdAt)
      || !isNonBlankString(value.expiresAt)
      || typeof value.replyPreview !== "string") {
      return undefined;
    }
    return {
      kind: "pending",
      confirmationId: value.confirmationId,
      requestId: value.requestId,
      accountId: value.accountId,
      messageId: value.messageId,
      subject: value.subject,
      fromName: value.fromName,
      fromAddress: value.fromAddress,
      sensitive: value.sensitive,
      createdAt: value.createdAt,
      expiresAt: value.expiresAt,
      replyPreview: value.replyPreview,
    };
  }
  if (value.kind === "sent") {
    if (!hasOnlyKeys(value, autoReplySentKeys)
      || !hasAllKeys(value, autoReplySentKeys)
      || !isNonBlankString(value.messageId)
      || !isNonBlankString(value.accountId)
      || typeof value.subject !== "string"
      || typeof value.toName !== "string"
      || !isNonBlankString(value.toAddress)
      || typeof value.replyPreview !== "string") {
      return undefined;
    }
    return {
      kind: "sent",
      messageId: value.messageId,
      accountId: value.accountId,
      subject: value.subject,
      toName: value.toName,
      toAddress: value.toAddress,
      replyPreview: value.replyPreview,
    };
  }
  return undefined;
}

export type DesktopBridge = {
  notify: (payload: NativeNotification) => Promise<{ shown: boolean }>;
  /**
   * Desktop only: runs the SAME pipeline a real new-mail alert uses — the
   * main process plays the configured custom sound (soft/bright) and pairs
   * it with a matching notification silence state. `soundPlayed` reports the
   * playback outcome so the settings page can surface a silent-fallback.
   */
  testNativeNotification?: (payload: NativeNotification) => Promise<{ shown: boolean; soundPlayed?: boolean }>;
  copyVerificationCode: (code: string) => Promise<{ copied: boolean }>;
  showItemInFolder?: (path: string) => Promise<void>;
  /** Desktop only: opens the userData directory where bounded diagnostic logs reside. */
  openLogsFolder?: () => Promise<boolean>;
  /**
   * Desktop only: durable renderer preferences. The desktop origin is an
   * ephemeral port, so localStorage cannot survive a relaunch; the main
   * process mirrors these entries into a userData JSON file. Keys are
   * "nami-mail.<feature>[.<detail>]" names; getLocalEntry resolves from the
   * preload's startup snapshot (synchronous, available before first render).
   */
  getLocalEntry?: (key: string) => string | null;
  setLocalEntry?: (key: string, value: string | null) => Promise<{ saved: boolean }>;
  quit?: () => void;
  /** Desktop only: registers/unregisters Nami Mail as a login item. */
  setLaunchAtStartup?: (enabled: boolean) => void;
  /** Desktop only: enables/disables the global window-focus shortcut. */
  setGlobalShortcutEnabled?: (enabled: boolean) => void;
  onAgentConfirmationResult?: (listener: (result: DesktopAgentConfirmationResult) => void) => () => void;
  getExternalPairingPrompt?: () => Promise<ExternalPairingPrompt | null | undefined>;
  onExternalPairingPrompt?: (listener: (prompt: ExternalPairingPrompt | null) => void) => () => void;
  onExternalPairingsChanged?: (listener: () => void) => () => void;
  getUpdateStatus: () => Promise<DesktopUpdateSnapshot | undefined>;
  checkForUpdates: () => Promise<DesktopUpdateSnapshot | undefined>;
  downloadUpdate: () => Promise<DesktopUpdateSnapshot | undefined>;
  skipUpdate: () => Promise<DesktopUpdateSnapshot | undefined>;
  snoozeUpdate: (durationMinutes: number) => Promise<DesktopUpdateSnapshot | undefined>;
  installUpdate: () => Promise<DesktopUpdateInstallResult>;
  onNewMail: (listener: (payload: DesktopMailNotice) => void) => () => void;
  onAutoReply?: (listener: (notice: DesktopAutoReplyNotice) => void) => () => void;
  onOpenMessage: (listener: (id: string) => void) => () => void;
  /** Desktop only: the tray "new mail" entry or a mailto:// protocol link asks the web app to compose. */
  onComposeNew?: (listener: (mailtoUrl?: string) => void) => () => void;
  /** Desktop only: the tray's "inbox" entry asks the web app to open the inbox view. */
  onOpenInbox?: (listener: () => void) => () => void;
  onHistoryNavigation?: (listener: (direction: "back" | "forward") => void) => () => void;
  onSettingsChanged: (listener: () => void) => () => void;
  onUpdateStatus: (listener: (snapshot: DesktopUpdateSnapshot) => void) => () => void;
  /** Desktop only: window-bar controls for the frameless window. */
  minimizeWindow?: () => void;
  toggleMaximizeWindow?: () => void;
  closeWindow?: () => void;
  isWindowMaximized?: () => Promise<boolean>;
  onMaximizedChange?: (listener: (maximized: boolean) => void) => () => void;
};

type RawDesktopBridge = Omit<DesktopBridge, "onAgentConfirmationResult" | "getExternalPairingPrompt" | "onExternalPairingPrompt" | "onAutoReply"> & {
  onAgentConfirmationResult?: (listener: (result: unknown) => void) => () => void;
  getExternalPairingPrompt?: () => Promise<unknown>;
  onExternalPairingPrompt?: (listener: (prompt: unknown) => void) => () => void;
  onAutoReply?: (listener: (event: unknown) => void) => () => void;
};

declare global {
  interface Window {
    namiDesktop?: RawDesktopBridge;
  }
}

export function desktopBridge(): DesktopBridge | undefined {
  if (typeof window === "undefined" || !window.namiDesktop) return undefined;
  const bridge = window.namiDesktop;
  return {
    ...bridge,
    onAgentConfirmationResult: bridge.onAgentConfirmationResult
      ? (listener) => bridge.onAgentConfirmationResult!((value) => {
        const result = normalizeDesktopAgentConfirmationResult(value);
        if (result) listener(result);
      })
      : undefined,
    getExternalPairingPrompt: bridge.getExternalPairingPrompt
      ? () => bridge.getExternalPairingPrompt!().then((value) => value === null ? null : externalPairingPromptSchema.safeParse(value).data)
      : undefined,
    onExternalPairingPrompt: bridge.onExternalPairingPrompt
      ? (listener) => bridge.onExternalPairingPrompt!((value) => {
        if (value === null) {
          listener(null);
        } else {
          const parsed = externalPairingPromptSchema.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }
      })
      : undefined,
    onAutoReply: bridge.onAutoReply
      ? (listener) => bridge.onAutoReply!((value) => {
        const notice = normalizeDesktopAutoReplyNotice(value);
        if (notice) listener(notice);
      })
      : undefined,
    getUpdateStatus: () => bridge.getUpdateStatus().then(normalizeDesktopUpdateSnapshot),
    checkForUpdates: () => bridge.checkForUpdates().then(requireDesktopUpdateSnapshot),
    downloadUpdate: () => bridge.downloadUpdate().then(requireDesktopUpdateSnapshot),
    skipUpdate: () => bridge.skipUpdate().then(requireDesktopUpdateSnapshot),
    snoozeUpdate: (durationMinutes) => bridge.snoozeUpdate(durationMinutes).then(requireDesktopUpdateSnapshot),
    installUpdate: () => bridge.installUpdate().then(normalizeDesktopUpdateInstallResult),
    onUpdateStatus: (listener) => bridge.onUpdateStatus((snapshot) => {
      const normalizedSnapshot = normalizeDesktopUpdateSnapshot(snapshot);
      if (normalizedSnapshot) listener(normalizedSnapshot);
    }),
  };
}

function updateErrorEvidence(error: unknown): string {
  if (error instanceof Error) return error.message.toLowerCase();
  return typeof error === "string" ? error.toLowerCase() : "";
}

/**
 * IPC failures are rare because the desktop updater normally returns a status
 * snapshot. When the bridge itself fails, keep the recovery advice specific
 * without exposing an Electron or network implementation detail to the user.
 */
const defaultTranslate: Translate = (key, values) => translate("zh-CN", key, values);

export function updateBridgeErrorMessage(error: unknown, fallback: string, t: Translate = defaultTranslate): string {
  const evidence = updateErrorEvidence(error);
  if (/invalid desktop updater response|malformed update snapshot/.test(evidence)) {
    return t("update.error.invalidResponse");
  }
  if (/signature|publisher|code.?sign|not signed|certificate.*identity|integrity|sha.?512|manifest/.test(evidence)) {
    return t("update.error.integrity");
  }
  if (/cert_|certificate|self signed|unable to verify|tls|ssl/.test(evidence)) {
    return t("update.error.tls");
  }
  if (/enotfound|eai_again|enetunreach|ehostunreach|econnrefused|econnreset|etimedout|timeout|network/.test(evidence)) {
    return t("update.error.network");
  }
  if (/403|rate[ _-]?limit|forbidden/.test(evidence)) {
    return t("update.error.rateLimited");
  }
  if (/404|not found|no published versions|asset_missing/.test(evidence)) {
    return t("update.error.notFound");
  }
  return fallback;
}
