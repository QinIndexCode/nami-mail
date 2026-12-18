import { contextBridge, ipcRenderer } from "electron";

// The sandboxed preload cannot require sibling modules outside the packaged
// asar, so the channel names are mirrored here and checked against
// agent/confirmation-channel.cts by tests/preload-channel-sync.test.ts.
const agentConfirmationIpcChannel = "nami:resolve-agent-confirmation";
const externalPairingPromptIpcChannel = "nami:external-pairing-prompt";
const externalPairingsChangedIpcChannel = "nami:external-pairings-changed";
const historyNavigationIpcChannel = "nami:history-navigation";

// The frameless window draws its own controls in the renderer; these channels
// are pinned to the handlers in main.mts by tests/preload-channel-sync.test.ts.
const windowControlChannels = {
  minimize: "nami:window-minimize",
  maximizeToggle: "nami:window-maximize-toggle",
  close: "nami:window-close",
  isMaximized: "nami:window-is-maximized",
  maximizedChanged: "nami:window-maximized-changed",
} as const;

type NativeNotification = {
  title: string;
  body: string;
  silent: boolean;
};

type NewMailPayload = {
  id: string;
  subject: string;
  fromName: string;
  fromAddress: string;
  count: number;
  shouldAlert: boolean;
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
const agentConfirmationResultKeys = new Set(["ok"]);
const agentConfirmationActionSelector = "button[data-nami-agent-confirmation-id][data-nami-agent-confirmation-decision]";
const agentConfirmationCardSelector = "[data-nami-agent-confirmation-card]";
const externalPairingDialogSelector = "dialog[open][data-nami-external-pairing-dialog]";

export type DesktopUpdatePhase = typeof updatePhases[number];
export type DesktopUpdateSuppression = typeof updateSuppressions[number];
export type DesktopUpdateReason = typeof updateReasons[number];
export type DesktopUpdateInstallStage = typeof updateInstallStages[number];
export type DesktopAgentConfirmationDecision = typeof agentConfirmationDecisions[number];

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

export type DesktopAgentConfirmationRequest = {
  confirmationId: string;
  decision: DesktopAgentConfirmationDecision;
};

export type DesktopAgentConfirmationResult = DesktopAgentConfirmationRequest & {
  ok: boolean;
};

type DesktopUpdateInstallResult = {
  accepted: boolean;
  snapshot?: DesktopUpdateSnapshot;
};

type ConfirmationActionElement = {
  disabled?: unknown;
  getAttribute: (name: string) => string | null;
  closest: (selector: string) => unknown;
};

type ConfirmationDocument = {
  addEventListener?: (type: "click", listener: (event: unknown) => void, options?: { capture?: boolean }) => void;
  removeEventListener?: (type: "click", listener: (event: unknown) => void, options?: { capture?: boolean }) => void;
};

type ConfirmationKeyEvent = {
  key: string;
  isTrusted: boolean;
  target: unknown;
  preventDefault: () => void;
  stopImmediatePropagation: () => void;
};

type ConfirmationKeyboardTarget = {
  addEventListener?: (type: "keydown", listener: (event: ConfirmationKeyEvent) => void, options?: { capture?: boolean }) => void;
  removeEventListener?: (type: "keydown", listener: (event: ConfirmationKeyEvent) => void, options?: { capture?: boolean }) => void;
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

function invokeUpdateSnapshot(channel: string, ...args: unknown[]): Promise<DesktopUpdateSnapshot | undefined> {
  return ipcRenderer.invoke(channel, ...args).then(normalizeDesktopUpdateSnapshot);
}

export function normalizeDesktopAgentConfirmationRequest(
  confirmationId: unknown,
  decision: unknown,
): DesktopAgentConfirmationRequest | undefined {
  if (typeof confirmationId !== "string" || !agentConfirmationIdentifierPattern.test(confirmationId)) return undefined;
  if (typeof decision !== "string" || !(agentConfirmationDecisions as readonly string[]).includes(decision)) return undefined;
  return { confirmationId, decision: decision as DesktopAgentConfirmationDecision };
}

function confirmationActionElement(value: unknown): ConfirmationActionElement | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<ConfirmationActionElement>;
  return typeof candidate.getAttribute === "function" && typeof candidate.closest === "function"
    ? candidate as ConfirmationActionElement
    : undefined;
}

function confirmationResolutionSucceeded(value: unknown): boolean {
  return isPlainRecord(value)
    && hasOnlyKeys(value, agentConfirmationResultKeys)
    && Object.prototype.hasOwnProperty.call(value, "ok")
    && value.ok === true;
}

/**
 * Browser-generated keyboard activation also creates a trusted click, while
 * HTMLElement.click() and dispatchEvent() do not. Do not use click.detail here.
 */
export function trustedDesktopAgentConfirmationRequest(event: unknown): DesktopAgentConfirmationRequest | undefined {
  if (!event || typeof event !== "object") return undefined;
  const click = event as { isTrusted?: unknown; target?: unknown };
  if (click.isTrusted !== true) return undefined;
  const target = confirmationActionElement(click.target);
  const button = target ? confirmationActionElement(target.closest(agentConfirmationActionSelector)) : undefined;
  if (!button || button.disabled === true || button.getAttribute("aria-disabled") === "true") return undefined;
  const request = normalizeDesktopAgentConfirmationRequest(
    button.getAttribute("data-nami-agent-confirmation-id"),
    button.getAttribute("data-nami-agent-confirmation-decision"),
  );
  if (!request) return undefined;
  const card = confirmationActionElement(button.closest(agentConfirmationCardSelector));
  return card?.getAttribute("data-nami-agent-confirmation-id") === request.confirmationId ? request : undefined;
}

/**
 * The handler runs in preload's isolated world, before renderer click handlers.
 * Renderer code can subscribe to the outcome but cannot invoke this operation.
 */
export function installTrustedDesktopAgentConfirmationClickHandler(
  documentTarget: ConfirmationDocument | undefined,
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
  publish: (result: DesktopAgentConfirmationResult) => void,
  keyboardTarget?: ConfirmationKeyboardTarget,
): () => void {
  const inFlight = new Set<string>();
  const resolve = (request: DesktopAgentConfirmationRequest | undefined) => {
    if (!request || inFlight.has(request.confirmationId)) return;
    inFlight.add(request.confirmationId);
    const publishResult = (ok: boolean) => publish(Object.freeze({ ...request, ok }));
    try {
      void invoke(agentConfirmationIpcChannel, request.confirmationId, request.decision)
        .then((result) => publishResult(confirmationResolutionSucceeded(result)), () => publishResult(false))
        .finally(() => inFlight.delete(request.confirmationId));
    } catch {
      publishResult(false);
      inFlight.delete(request.confirmationId);
    }
  };
  const onClick = (event: unknown) => resolve(trustedDesktopAgentConfirmationRequest(event));
  const onKeyDown = (event: ConfirmationKeyEvent) => {
    if (!event.isTrusted) return;
    const dialog = confirmationActionElement(confirmationActionElement(event.target)?.closest(externalPairingDialogSelector));
    if (!dialog) return;
    // Let the browser handle focus, scrolling and button activation in the top-layer dialog.
    // App shortcuts and focus traps underneath the dialog should not handle these keys.
    event.stopImmediatePropagation();
    if (event.key !== "Escape") return;
    event.preventDefault();
    resolve(normalizeDesktopAgentConfirmationRequest(dialog.getAttribute("data-nami-agent-confirmation-id"), "reject"));
  };
  documentTarget?.addEventListener?.("click", onClick, { capture: true });
  keyboardTarget?.addEventListener?.("keydown", onKeyDown, { capture: true });
  return () => {
    documentTarget?.removeEventListener?.("click", onClick, { capture: true });
    keyboardTarget?.removeEventListener?.("keydown", onKeyDown, { capture: true });
  };
}

const rendererEvents = globalThis as unknown as ConfirmationKeyboardTarget & {
  addEventListener?: (type: "online", listener: () => void) => void;
  document?: ConfirmationDocument;
};
if (contextBridge && ipcRenderer) {
  const confirmationResultListeners = new Set<(result: DesktopAgentConfirmationResult) => void>();
  installTrustedDesktopAgentConfirmationClickHandler(
    rendererEvents.document,
    (channel, ...args) => ipcRenderer.invoke(channel, ...args),
    (result) => {
      for (const listener of [...confirmationResultListeners]) {
        try {
          listener(result);
        } catch {
          // A renderer listener must not affect the desktop confirmation path.
        }
      }
    },
    rendererEvents,
  );
  rendererEvents.addEventListener?.("online", () => {
    ipcRenderer.send("nami:update-network-online");
  });

  // Durable renderer preferences (main writes them into a userData file; see
  // renderer-local-store.mts). The renderer origin is an ephemeral port, so
  // localStorage is wiped on every launch — this store survives restarts. The
  // initial read is a one-shot synchronous handshake so the app's first frame
  // can resolve preferences (locale) before any async settings arrive.
  let localStoreEntries: Record<string, string> = {};
  try {
    const read = ipcRenderer.sendSync("nami:local-store-read") as unknown;
    if (read && typeof read === "object" && !Array.isArray(read)) {
      localStoreEntries = read as Record<string, string>;
    }
  } catch {
    localStoreEntries = {};
  }

  contextBridge.exposeInMainWorld("namiDesktop", {
    notify: (payload: NativeNotification) => ipcRenderer.invoke("nami:notify", payload),
    testNativeNotification: (payload: NativeNotification) => ipcRenderer.invoke("nami:test-native-notification", payload),
    copyVerificationCode: (code: string) => ipcRenderer.invoke("nami:copy-verification-code", code),
    getLocalEntry: (key: string) => {
      if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(localStoreEntries, key)) return null;
      return localStoreEntries[key] ?? null;
    },
    setLocalEntry: (key: string, value: string | null) => {
      if (typeof key !== "string" || (value !== null && typeof value !== "string")) return Promise.resolve({ saved: false });
      return ipcRenderer.invoke("nami:local-store-set", key, value).then((result: unknown) => {
        const saved = Boolean(result && typeof result === "object" && (result as { saved?: unknown }).saved);
        if (saved) {
          if (value === null) delete localStoreEntries[key];
          else localStoreEntries[key] = value;
        }
        return { saved };
      }).catch(() => ({ saved: false }));
    },
    showItemInFolder: (path: string) => ipcRenderer.invoke("nami:show-item-in-folder", path),
    openLogsFolder: (): Promise<boolean> => ipcRenderer.invoke("nami:open-logs-folder").then(Boolean).catch(() => false),
    setLaunchAtStartup: (enabled: boolean) => {
      if (typeof enabled !== "boolean") return;
      ipcRenderer.send("nami:set-launch-at-startup", enabled);
    },
    setGlobalShortcutEnabled: (enabled: boolean) => {
      if (typeof enabled !== "boolean") return;
      ipcRenderer.send("nami:set-global-shortcut", enabled);
    },
    onAgentConfirmationResult: (listener: unknown) => {
      if (typeof listener !== "function") return () => undefined;
      const resultListener = listener as (result: DesktopAgentConfirmationResult) => void;
      confirmationResultListeners.add(resultListener);
      return () => confirmationResultListeners.delete(resultListener);
    },
    getExternalPairingPrompt: () => ipcRenderer.invoke(externalPairingPromptIpcChannel),
    onExternalPairingPrompt: (listener: (prompt: unknown) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, prompt: unknown) => listener(prompt);
      ipcRenderer.on(externalPairingPromptIpcChannel, wrapped);
      return () => ipcRenderer.removeListener(externalPairingPromptIpcChannel, wrapped);
    },
    onExternalPairingsChanged: (listener: () => void) => {
      const wrapped = () => listener();
      ipcRenderer.on(externalPairingsChangedIpcChannel, wrapped);
      return () => ipcRenderer.removeListener(externalPairingsChangedIpcChannel, wrapped);
    },
    getUpdateStatus: (): Promise<DesktopUpdateSnapshot | undefined> => invokeUpdateSnapshot("nami:update-get-status"),
    checkForUpdates: (): Promise<DesktopUpdateSnapshot | undefined> => invokeUpdateSnapshot("nami:update-check"),
    downloadUpdate: (): Promise<DesktopUpdateSnapshot | undefined> => invokeUpdateSnapshot("nami:update-download"),
    skipUpdate: (): Promise<DesktopUpdateSnapshot | undefined> => invokeUpdateSnapshot("nami:update-skip"),
    snoozeUpdate: (durationMinutes: number): Promise<DesktopUpdateSnapshot | undefined> => invokeUpdateSnapshot("nami:update-snooze", durationMinutes),
    installUpdate: (): Promise<DesktopUpdateInstallResult> => ipcRenderer.invoke("nami:update-install").then(normalizeDesktopUpdateInstallResult),
    quit: () => ipcRenderer.send("nami:quit"),
    onNewMail: (listener: (payload: NewMailPayload) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, payload: NewMailPayload) => listener(payload);
      ipcRenderer.on("nami:new-mail", wrapped);
      return () => ipcRenderer.removeListener("nami:new-mail", wrapped);
    },
    onAutoReply: (listener: (event: unknown) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, event: unknown) => listener(event);
      ipcRenderer.on("nami:auto-reply", wrapped);
      return () => ipcRenderer.removeListener("nami:auto-reply", wrapped);
    },
    onOpenMessage: (listener: (id: string) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, id: string) => listener(id);
      ipcRenderer.on("nami:open-message", wrapped);
      return () => ipcRenderer.removeListener("nami:open-message", wrapped);
    },
    onComposeNew: (listener: (mailtoUrl?: string) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, mailtoUrl?: unknown) => {
        listener(typeof mailtoUrl === "string" ? mailtoUrl : undefined);
      };
      ipcRenderer.on("nami:compose-new", wrapped);
      return () => ipcRenderer.removeListener("nami:compose-new", wrapped);
    },
    onOpenInbox: (listener: () => void) => {
      const wrapped = () => listener();
      ipcRenderer.on("nami:open-inbox", wrapped);
      return () => ipcRenderer.removeListener("nami:open-inbox", wrapped);
    },
    onHistoryNavigation: (listener: (direction: "back" | "forward") => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, direction: unknown) => {
        if (direction === "back" || direction === "forward") listener(direction);
      };
      ipcRenderer.on(historyNavigationIpcChannel, wrapped);
      return () => { ipcRenderer.removeListener(historyNavigationIpcChannel, wrapped); };
    },
    onSettingsChanged: (listener: () => void) => {
      const wrapped = () => listener();
      ipcRenderer.on("nami:settings-changed", wrapped);
      return () => ipcRenderer.removeListener("nami:settings-changed", wrapped);
    },
    onUpdateStatus: (listener: (snapshot: DesktopUpdateSnapshot) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, snapshot: unknown) => {
        const normalizedSnapshot = normalizeDesktopUpdateSnapshot(snapshot);
        if (normalizedSnapshot) listener(normalizedSnapshot);
      };
      ipcRenderer.on("nami:update-status", wrapped);
      return () => ipcRenderer.removeListener("nami:update-status", wrapped);
    },
    minimizeWindow: () => ipcRenderer.send(windowControlChannels.minimize),
    toggleMaximizeWindow: () => ipcRenderer.send(windowControlChannels.maximizeToggle),
    closeWindow: () => ipcRenderer.send(windowControlChannels.close),
    isWindowMaximized: (): Promise<boolean> => ipcRenderer.invoke(windowControlChannels.isMaximized),
    onMaximizedChange: (listener: (maximized: boolean) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, maximized: unknown) => {
        listener(maximized === true);
      };
      ipcRenderer.on(windowControlChannels.maximizedChanged, wrapped);
      return () => ipcRenderer.removeListener(windowControlChannels.maximizedChanged, wrapped);
    },
  });
}
