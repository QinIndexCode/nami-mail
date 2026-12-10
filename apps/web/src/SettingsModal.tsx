import SettingsDataPanel from "./settings/SettingsDataPanel";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode, type RefObject } from "react";
import {
  KeyRound,
  LoaderCircle,
  RotateCcw,
  Trash2,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { api } from "./api";
import type { AgentBootstrap, AgentProviderList } from "./agentTypes";
import { desktopBridge, type DesktopUpdateSnapshot, updateBridgeErrorMessage } from "./desktop";
import type { MatchedSearchItem } from "./settings/settings-search";

import FilterRulesSection from "./FilterRulesSection";
import AgentMemoryDialog from "./AgentMemoryDialog";
import AutoReplyPendingDialog from "./AutoReplyPendingDialog";
import AutoReplyDecisionsDialog from "./AutoReplyDecisionsDialog";
import AutoReplySandboxDialog from "./settings/AutoReplySandboxDialog";
import { useI18n } from "./i18n";
import { playNotificationSound, primeNotificationSound } from "./sounds";
import { useTranslationSettings } from "./settings/useTranslationSettings";
import { presentUpdateSnapshot } from "./updatePresentation";
import { useDialogFocus } from "./hooks/useDialogFocus";
import { useDismissTransition } from "./hooks/useDismissTransition";
import { durableSet } from "./durablePreferences";
import { defaultAppSettings, type Account, type AgentAccessLevel, type AppSettings, type AppSettingsPatch, type BackgroundPreset, type NotificationSound } from "./types";
import { FormNotice, type Notice } from "./FormNotice";
import { errorMessage, backgroundContentTypeForFile, revokeDemoObjectUrl, expandedThemedSelectOwnsEscape, maxBackgroundUploadBytes, settingsConfirmationCopy, type PendingSettingsConfirmation } from "./settings/settings-utils";
import {
  SETTINGS_CATEGORY_STORAGE_KEY,
  isDesktopSettingsRuntime,
  readStoredSettingsCategory,
  settingsCategoryLabelKeys,
  type SettingsCategoryId,
} from "./settings/settings-categories";
import SettingsNavigation from "./settings/SettingsNavigation";
import SettingsAgentSection from "./settings/SettingsAgentSection";
import SettingsModelsSection from "./settings/SettingsModelsSection";
import SettingsToolsSection from "./settings/SettingsToolsSection";
import SettingsConnectionsSection from "./settings/SettingsConnectionsSection";
import SettingsTranslationSection from "./settings/SettingsTranslationSection";
import SettingsAppearanceSection from "./settings/SettingsAppearanceSection";
import {
  SettingsDesktopPanel,
  SettingsLanguagePanel,
  SettingsNotificationsPanel,
  SettingsSyncPanel,
} from "./settings/SettingsCategoryPanels";

const isDesktopRuntime = isDesktopSettingsRuntime();

type SearchDestination = Pick<MatchedSearchItem, "targetId" | "tab"> & { categoryId: SettingsCategoryId };

export type SettingsModalProps = {
  settings: AppSettings;
  accounts: Account[];
  onClose: () => void;
  /** Receives the fully persisted settings result, not a partial patch. */
  onSettingsChange: (next: AppSettings) => void | Promise<void>;
  /** Lets the host own native desktop notification testing when desired. */
  onTestNotification?: (settings: AppSettings) => void | Promise<void>;
  /** Lets the host share its notification-audio policy with this modal. */
  onTestSound?: (sound: NotificationSound) => void | Promise<void>;
  /** Refreshes reader translation status after service configuration changes. */
  onTranslationConfigurationChanged?: () => void | Promise<void>;
  /** Seeds the embedded models panel's first frame from the App-level agent
   *  bootstrap preload; the panel still refetches the list when it mounts. */
  agentProviderSeed?: Pick<AgentBootstrap, "providers" | "defaultProviderId">;
  /** Notified when the embedded models panel saves or deletes a provider, so
   *  the host can sync the workspace (composer badge, model picker). */
  onAgentProviderListChanged?: (providers: AgentProviderList) => void;
  /** Deep link: when `nonce` changes — including on a cold mount with the
   *  request already present — the modal switches to `category`. The nonce
   *  beats the persisted-category restore. */
  categoryRequest?: { category: SettingsCategoryId; nonce: number } | null;
  restoreFocusRef?: RefObject<HTMLElement | null>;
  /** Visible control used only when the original trigger disappears, such as a closed mobile drawer. */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  /** Demo settings are intentionally in-memory and are never sent to the local API. */
  demoMode?: boolean;
};

const restoreDefaultsPatch: AppSettingsPatch = {
  theme: defaultAppSettings.theme,
  locale: defaultAppSettings.locale,
  backgroundPreset: defaultAppSettings.backgroundPreset,
  backgroundIntensity: defaultAppSettings.backgroundIntensity,
  notificationsEnabled: defaultAppSettings.notificationsEnabled,
  notifyWhenFocused: defaultAppSettings.notifyWhenFocused,
  notificationSound: defaultAppSettings.notificationSound,
  refreshIntervalSeconds: defaultAppSettings.refreshIntervalSeconds,
  realtimePushEnabled: defaultAppSettings.realtimePushEnabled,
  closeBehavior: defaultAppSettings.closeBehavior,
  launchAtStartup: defaultAppSettings.launchAtStartup,
  globalShortcutEnabled: defaultAppSettings.globalShortcutEnabled,
  agentToolRoundLimit: defaultAppSettings.agentToolRoundLimit,
  listDensity: defaultAppSettings.listDensity,
  avatarGravatarEnabled: defaultAppSettings.avatarGravatarEnabled,
  avatarBimiEnabled: defaultAppSettings.avatarBimiEnabled,
};

export default function SettingsModal({
  settings,
  accounts,
  onClose,
  onSettingsChange,
  onTestNotification,
  onTestSound,
  onTranslationConfigurationChanged,
  agentProviderSeed,
  onAgentProviderListChanged,
  categoryRequest = null,
  restoreFocusRef, fallbackFocusRef,
  demoMode = false,
}: SettingsModalProps) {
  const { locale, locales, setLocale, t, formatDate } = useI18n();
  const [currentSettings, setCurrentSettings] = useState(settings);
  const [notice, setNotice] = useState<Notice>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [intensityDraft, setIntensityDraft] = useState(settings.backgroundIntensity);
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingSettingsConfirmation | null>(null);
  /** Holds the pending access-level patch while the full-access warning is open. */
  const [pendingFullAccess, setPendingFullAccess] = useState<{ patch: AppSettingsPatch; successMessage: string | null } | null>(null);
  const [backgroundUploadError, setBackgroundUploadError] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateSnapshot | null>(null);
  // Bumped by every pushed update-status event: an action's own snapshot was
  // taken before any event broadcast while it ran, so it may only win when no
  // event intervened (the same rule the App-level footer follows).
  const updateEventSeqRef = useRef(0);
  const [updateActionBusy, setUpdateActionBusy] = useState<"check" | "download" | "skip" | "snooze" | "install" | null>(null);
  const [updateSnoozeMinutes, setUpdateSnoozeMinutes] = useState(24 * 60);
  const [autoReplyDialogOpen, setAutoReplyDialogOpen] = useState(false);
  const [autoReplyDecisionsOpen, setAutoReplyDecisionsOpen] = useState(false);
  const [memoryDialogOpen, setMemoryDialogOpen] = useState(false);
  const [autoReplySandboxOpen, setAutoReplySandboxOpen] = useState(false);
  // Reported by the models panel: a form dialog stacked over it, and whether a
  // save / connection check is running there. Both gate this dialog's own close
  // paths, because a models save also checks the connection and can take tens
  // of seconds — closing now would hide the result the user is waiting for.
  const [modelsOverlayOpen, setModelsOverlayOpen] = useState(false);
  const [modelsBusy, setModelsBusy] = useState(false);
  const [connectionsOverlayOpen, setConnectionsOverlayOpen] = useState(false);
  const [connectionsBusy, setConnectionsBusy] = useState(false);
  const [filtersOverlayOpen, setFiltersOverlayOpen] = useState(false);
  // The data & privacy panel owns its own detail dialogs; while one is up, the
  // settings modal yields Escape/close to it instead of closing underneath.
  const [dataOverlayOpen, setDataOverlayOpen] = useState(false);
  // One visible panel at a time; the sidebar switches categories instead of
  // scrolling. The choice persists so reopening the modal lands where the user
  // left off, and a stored "desktop" is ignored on browser runtimes. A deep
  // link present at mount wins over the persisted category.
  const [activeCategory, setActiveCategory] = useState<SettingsCategoryId>(() => categoryRequest?.category ?? readStoredSettingsCategory(isDesktopRuntime));
  const [searchDestination, setSearchDestination] = useState<SearchDestination | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try {
      // Durable layer: on the desktop the ephemeral origin wipes localStorage,
      // so the last category is mirrored into the main-process store.
      durableSet(SETTINGS_CATEGORY_STORAGE_KEY, activeCategory);
    } catch {
      // Storage may be unavailable (private mode); the choice simply does not persist.
    }
    setNotice(null);
  }, [activeCategory]);
  // Deep-link requests arriving while the modal is open (workspace "configure
  // model" buttons): each nonce is applied once. The ref is seeded with the
  // mount-time nonce, which the initial state above already adopted.
  const lastCategoryRequestNonceRef = useRef<number | null>(categoryRequest?.nonce ?? null);
  useEffect(() => {
    if (!categoryRequest || lastCategoryRequestNonceRef.current === categoryRequest.nonce) return;
    // A models form, connections dialog or filter-rules modal stacked over the panel owns the interaction.
    // Switching now would unmount the panel under it and drop its draft without ever asking.
    // The nonce is deliberately not consumed: the deep link lands as soon as the overlay is gone.
    if (modelsOverlayOpen || filtersOverlayOpen || connectionsOverlayOpen || dataOverlayOpen) return;
    lastCategoryRequestNonceRef.current = categoryRequest.nonce;
    setSearchDestination(null);
    setActiveCategory(categoryRequest.category);
    if (settingsBody.current) settingsBody.current.scrollTop = 0;
  }, [categoryRequest, modelsOverlayOpen, filtersOverlayOpen, connectionsOverlayOpen, dataOverlayOpen]);
  // The embedded models panel hosts both inner tabs (providers / MCP servers);
  // switching them swaps the body in place so the panel never remounts.
  const uploadInput = useRef<HTMLInputElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const settingsDialog = useRef<HTMLElement>(null);
  // Portal host for the models forms (see SettingsModelsSection): the panel
  // they used to render under keeps a transformed ancestor alive through its
  // entry animation, which would capture their `position: fixed` backdrop.
  const settingsBackdrop = useRef<HTMLDivElement>(null);
  const settingsBody = useRef<HTMLDivElement>(null);
  const confirmationDialog = useRef<HTMLElement>(null);
  const backgroundAlert = useRef<HTMLElement>(null);
  const activeLocale = currentSettings.locale || locale;
  const controlsBusy = Boolean(busyAction || updateActionBusy === "install" || modelsBusy || connectionsBusy);
  // Translation service state, its load effect and the save/remove flows live in
  // one hook; the modal only wires the result into the panel and the close guards.
  const {
    hasUnsavedTranslationDraft,
    discardTranslationDraft,
    removeTranslationConfiguration,
    removeTranslationApiKey,
    ...translationSectionProps
  } = useTranslationSettings({
    demoMode,
    busyAction,
    setBusyAction,
    controlsBusy,
    setNotice,
    t,
    onTranslationConfigurationChanged,
  });
  // While a models form or filter rule modal is stacked over the panel, close is owned by that form.
  // The header X and "done" therefore look like live buttons that silently do
  // nothing: they show as disabled and say why.
  const formsOverlayOpen = modelsOverlayOpen || filtersOverlayOpen || connectionsOverlayOpen;
  const closeBlocked = controlsBusy || formsOverlayOpen || dataOverlayOpen;
  const closeBlockedHint = (modelsOverlayOpen || connectionsOverlayOpen) ? t("settings.models.formOpenHint") : null;
  const updatePresentation = updateStatus ? presentUpdateSnapshot(updateStatus, t) : null;
  const pendingTranslationDiscard = pendingConfirmation === "discard-translation-changes"
    || pendingConfirmation === "discard-translation-changes-and-open-models";

  const dismissBackgroundUploadError = () => {
    setBackgroundUploadError(null);
  };

  const { closing, requestClose: requestExit } = useDismissTransition(() => {
    onClose();
  });
  const { closing: confirmClosing, requestClose: requestConfirmClose, reset: resetConfirmClosing } = useDismissTransition(() => setPendingConfirmation(null));
  const { closing: alertClosing, requestClose: requestAlertClose, reset: resetAlertClosing } = useDismissTransition(dismissBackgroundUploadError);

  const requestClose = useCallback(() => {
    if (controlsBusy) return;
    // Same yield Escape already makes below: a stacked models form, connections dialog or filter rules modal
    // owns the interaction. Closing here would unmount the panel under it and drop the
    // draft it holds without ever asking.
    if (modelsOverlayOpen || filtersOverlayOpen || connectionsOverlayOpen || dataOverlayOpen) return;
    if (hasUnsavedTranslationDraft) {
      resetConfirmClosing();
      setPendingConfirmation("discard-translation-changes");
      return;
    }
    requestExit();
  }, [connectionsOverlayOpen, controlsBusy, dataOverlayOpen, filtersOverlayOpen, hasUnsavedTranslationDraft, modelsOverlayOpen, requestExit, resetConfirmClosing]);

  // The "configure model" entry (agent panel button, translation-discard
  // confirmation) now switches to the models category in place — the embedded
  // panel lives here, so the dialog never closes to jump to the workspace.
  const openModelsCategory = () => {
    if (hasUnsavedTranslationDraft) {
      resetConfirmClosing();
      setPendingConfirmation("discard-translation-changes-and-open-models");
      return;
    }
    selectCategory("models");
  };

  const openConnectionsCategory = () => {
    selectCategory("connections");
  };

  useEffect(() => {
    // Our own save echoes straight back through this prop. Adopting it would
    // rebuild every field from the server snapshot, discarding whatever the user
    // has typed since the save started (translation endpoint, reply templates).
    // A change made anywhere else carries a different updatedAt and is adopted.
    if (settings.updatedAt && settings.updatedAt === lastPublishedSettingsAtRef.current) return;
    setCurrentSettings(settings);
  }, [settings]);

  useEffect(() => {
    setIntensityDraft(currentSettings.backgroundIntensity);
  }, [currentSettings.backgroundIntensity]);

  useEffect(() => {
    setLocale(activeLocale);
  }, [activeLocale, setLocale]);

  useEffect(() => {
    if (!isDesktopRuntime) return undefined;
    const bridge = desktopBridge();
    if (!bridge) return undefined;
    let active = true;
    let receivedUpdateEvent = false;
    void bridge.getUpdateStatus().then((snapshot) => {
      // A broadcast received after subscribing is newer than this initial read.
      if (active && !receivedUpdateEvent && snapshot) setUpdateStatus(snapshot);
    }).catch(() => undefined);
    const removeListener = bridge.onUpdateStatus((snapshot) => {
      receivedUpdateEvent = true;
      updateEventSeqRef.current += 1;
      if (active) setUpdateStatus(snapshot);
    });
    return () => {
      active = false;
      removeListener();
    };
  }, []);

  useLayoutEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target instanceof Element ? event.target : null;
      const activeElement = document.activeElement instanceof Element ? document.activeElement : null;
      // The select owns Escape while its listbox is expanded. This listener is
      // capture-phase so without the guard it would close the whole dialog
      // before the combobox has a chance to close only its own menu. The
      // active element fallback covers retargeted key events.
      if (expandedThemedSelectOwnsEscape(target, activeElement)) return;
      const searchInput = searchInputRef.current;
      if (searchInput && (target === searchInput || activeElement === searchInput)
        && (searchInput.value || event.isComposing || event.keyCode === 229)) return;
      // The models form dialog, connections dialog or filter rules modal owns Escape while it is up. Yield before stopping the
      // event, otherwise the inner layer never sees it and this dialog would
      // close underneath the form.
      if (modelsOverlayOpen || filtersOverlayOpen || connectionsOverlayOpen || dataOverlayOpen) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (controlsBusy) return;
      if (backgroundUploadError) {
        requestAlertClose();
        return;
      }
      if (pendingConfirmation) {
        requestConfirmClose();
        return;
      }
      requestClose();
    };
    window.addEventListener("keydown", closeOnEscape, true);
    return () => window.removeEventListener("keydown", closeOnEscape, true);
  }, [backgroundUploadError, connectionsOverlayOpen, controlsBusy, dataOverlayOpen, filtersOverlayOpen, modelsOverlayOpen, pendingConfirmation, requestClose, requestConfirmClose, requestAlertClose]);

  useDialogFocus(true, settingsDialog, { restoreFocusRef, fallbackFocusRef, suspended: Boolean(pendingConfirmation || backgroundUploadError || autoReplyDialogOpen || autoReplyDecisionsOpen || memoryDialogOpen || autoReplySandboxOpen || modelsOverlayOpen || filtersOverlayOpen || connectionsOverlayOpen || dataOverlayOpen) });
  useDialogFocus(Boolean(pendingConfirmation), confirmationDialog, { fallbackFocusRef: settingsDialog });
  useDialogFocus(Boolean(backgroundUploadError), backgroundAlert, { restoreFocusRef: uploadButton });

  const publishSettings = async (next: AppSettings): Promise<AppSettings> => {
    lastPublishedSettingsAtRef.current = next.updatedAt ?? null;
    setCurrentSettings(next);
    await onSettingsChange(next);
    return next;
  };

  /** Sequence number of the newest settings write; older ones must not publish. */
  const settingsWriteRef = useRef(0);
  /** `updatedAt` of the last snapshot this modal published (see the echo guard). */
  const lastPublishedSettingsAtRef = useRef<string | null>(null);

  /**
   * Optimistic settings update: applies the patch to local state immediately
   * (so the UI reacts instantly), then syncs to the server in the background.
   * If the server request fails, the previous settings are restored.
   *
   * This avoids the "pessimistic lock" pattern where `busyAction` disables all
   * controls while waiting for the API response, which caused visible UI lag
   * on theme switches and other reversible settings. Because saves are not
   * serialized, the newest write owns the state (see settingsWriteRef).
   */
  const applyOptimisticSettings = async (
    patch: AppSettingsPatch,
    successMessage: string | null,
  ): Promise<AppSettings | undefined> => {
    const previousSettings = currentSettings;
    const optimisticNext: AppSettings = {
      ...currentSettings,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    // Two saves issued back to back (theme, then density) can resolve out of
    // order, and the older response — or its rollback — would then put an older
    // snapshot on top of the newer one: the option the user just picked snaps
    // back, and sometimes stays back. Only the newest write may publish.
    const writeId = ++settingsWriteRef.current;
    const newestWrite = () => settingsWriteRef.current === writeId;
    const publish = async (next: AppSettings) => {
      if (!newestWrite()) return;
      lastPublishedSettingsAtRef.current = next.updatedAt ?? null;
      setCurrentSettings(next);
      await onSettingsChange(next);
    };
    // Apply immediately — UI reacts before the API round-trip. This one is
    // unconditional: it is the newest intent at this instant.
    lastPublishedSettingsAtRef.current = optimisticNext.updatedAt ?? null;
    setCurrentSettings(optimisticNext);
    try {
      await onSettingsChange(optimisticNext);
    } catch {
      // If the host rejects the change, roll back.
      await publish(previousSettings);
      return undefined;
    }
    try {
      const serverNext = demoMode
        ? optimisticNext
        : await api.updateSettings(patch);
      // If the server returned a different result (e.g. normalised values),
      // reconcile local state without flickering.
      if (serverNext !== optimisticNext) {
        await publish(serverNext);
      }
      // Most settings take effect visually the moment they are changed, so a
      // success banner is noise; only surface messages that carry information
      // (demo session-scoped saves, submit-style saves).
      if (successMessage) {
        // Demo mode appends the session-only caveat so the user knows the
        // change will not survive a restart.
        setNotice({
          kind: "success",
          message: demoMode ? t("settings.demo.resetAfterSession", { message: successMessage }) : successMessage,
        });
      }
      return serverNext;
    } catch (error) {
      // Roll back on failure — again only if this is still the newest write, so
      // a stale failure cannot undo a newer successful save or nag about it.
      await publish(previousSettings);
      if (newestWrite()) setNotice({ kind: "error", message: errorMessage(error, t("settings.error.save"), t) });
      return undefined;
    }
  };

  /**
   * Applies an access-level change. Switching to full-access first shows a
   * warning dialog; only after the user confirms is the patch applied.
   */
  const requestAccessLevelChange = (patch: AppSettingsPatch, value: AgentAccessLevel, successMessage: string | null) => {
    if (value === "full-access") {
      setPendingFullAccess({ patch, successMessage });
      resetConfirmClosing();
      setPendingConfirmation("enable-full-access");
      return;
    }
    void applyOptimisticSettings(patch, successMessage);
  };

  const changeLocale = (nextLocale: string) => {
    if (nextLocale === currentSettings.locale || busyAction) return;
    void applyOptimisticSettings({ locale: nextLocale }, null);
  };

  const choosePreset = (preset: Exclude<BackgroundPreset, "custom">) => {
    void applyOptimisticSettings({ backgroundPreset: preset }, null);
  };

  const commitIntensity = () => {
    if (intensityDraft === currentSettings.backgroundIntensity || busyAction) return;
    void applyOptimisticSettings({ backgroundIntensity: intensityDraft }, null);
  };

  const uploadBackground = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || busyAction) return;
    const contentType = backgroundContentTypeForFile(file);
    if (!contentType) {
      resetAlertClosing();
      setBackgroundUploadError(t("settings.background.unsupportedFile", { filename: file.name }));
      return;
    }
    if (file.size > maxBackgroundUploadBytes) {
      resetAlertClosing();
      setBackgroundUploadError(t("settings.background.fileTooLarge", { filename: file.name }));
      return;
    }

    setBusyAction("background-upload");
    setNotice(null);
    let demoObjectUrl: string | null = null;
    let saved = false;
    try {
      const next = demoMode
        ? (() => {
          demoObjectUrl = URL.createObjectURL(file);
          return {
          ...currentSettings,
          backgroundPreset: "custom" as const,
          customBackgroundUrl: demoObjectUrl,
          updatedAt: new Date().toISOString(),
          };
        })()
        : await api.uploadBackground(file, contentType);
      await publishSettings(next);
      saved = true;
      if (demoMode) revokeDemoObjectUrl(currentSettings.customBackgroundUrl);
      setNotice({
        kind: "success",
        message: demoMode ? t("settings.background.customDemo") : t("settings.background.customSaved"),
      });
    } catch (error) {
      if (demoObjectUrl && !saved) revokeDemoObjectUrl(demoObjectUrl);
      resetAlertClosing();
      setBackgroundUploadError(errorMessage(error, t("settings.error.saveCustomBackground"), t));
    } finally {
      setBusyAction(null);
    }
  };

  const chooseCustomBackground = () => {
    if (currentSettings.customBackgroundUrl) {
      void applyOptimisticSettings({ backgroundPreset: "custom" }, null);
      return;
    }
    uploadInput.current?.click();
  };

  const clearCustomBackground = async () => {
    if (!currentSettings.customBackgroundUrl || busyAction) return;
    setBusyAction("background-remove");
    setNotice(null);
    const demoObjectUrl = demoMode ? currentSettings.customBackgroundUrl : null;
    try {
      const next = demoMode
        ? {
          ...currentSettings,
          backgroundPreset: "coast" as const,
          customBackgroundUrl: null,
          updatedAt: new Date().toISOString(),
        }
        : await api.removeBackground();
      await publishSettings(next);
      if (demoObjectUrl) revokeDemoObjectUrl(demoObjectUrl);
      setNotice({ kind: "success", message: demoMode ? t("settings.background.demoCleared") : t("settings.background.customDeleted") });
    } catch (error) {
      setNotice({ kind: "error", message: errorMessage(error, t("settings.error.deleteCustomBackground"), t) });
    } finally {
      setBusyAction(null);
    }
  };

  const notifyInBrowser = async (silent = currentSettings.notificationSound === "none") => {
    const bridge = desktopBridge();
    if (bridge) {
      await bridge.notify({
        title: t("app.name"),
        body: t("settings.notifications.testBody"),
        silent,
      });
      return;
    }
    if (isDesktopRuntime) throw new Error(t("settings.error.desktopNotificationsUnavailable"));
    if (!("Notification" in window)) throw new Error(t("settings.error.browserNotificationsUnsupported"));
    let permission = Notification.permission;
    if (permission === "default") permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error(t("settings.error.notificationsPermission"));
    new Notification(t("app.name"), { body: t("settings.notifications.testBody"), silent });
  };

  const previewSound = async (sound: NotificationSound) => {
    if (sound === "none") return;
    if (onTestSound) {
      await onTestSound(sound);
      return;
    }
    const primed = await primeNotificationSound();
    if (primed) playNotificationSound(sound);
  };

  const testNotification = async () => {
    if (busyAction) return;
    setBusyAction("notification-test");
    setNotice(null);
    try {
      if (onTestNotification) {
        // The App-level test runs the FULL pipeline (banner plus the main-
        // process custom sound on desktop), so nothing extra to play here.
        await onTestNotification(currentSettings);
      } else {
        const customSound = currentSettings.notificationSound !== "none" && currentSettings.notificationSound !== "system";
        if (customSound) {
          const primed = await primeNotificationSound();
          const audible = primed && playNotificationSound(currentSettings.notificationSound);
          await notifyInBrowser(!audible);
          if (!audible) {
            // The prime failed (e.g. blocked audio device): the banner above
            // already fell back to the audible default — no extra tone.
            return;
          }
        } else {
          await notifyInBrowser(currentSettings.notificationSound === "none");
        }
      }
      setNotice({ kind: "success", message: t("settings.notifications.testSent") });
    } catch (error) {
      setNotice({ kind: "error", message: errorMessage(error, t("settings.error.sendTestNotification"), t) });
    } finally {
      setBusyAction(null);
    }
  };

  const runUpdateAction = async (
    action: "check" | "download" | "skip" | "snooze",
    operation: () => Promise<DesktopUpdateSnapshot | undefined>,
  ) => {
    if (updateActionBusy) return;
    setUpdateActionBusy(action);
    setNotice(null);
    // The operation's own snapshot predates any progress event broadcast while
    // it ran; only apply it when nothing newer arrived meanwhile.
    const seqAtStart = updateEventSeqRef.current;
    try {
      const next = await operation();
      if (next && updateEventSeqRef.current === seqAtStart) setUpdateStatus(next);
    } catch (error) {
      setNotice({ kind: "error", message: updateBridgeErrorMessage(error, t("settings.error.updateAction"), t) });
    } finally {
      setUpdateActionBusy(null);
    }
  };

  const checkForUpdates = () => {
    const bridge = desktopBridge();
    if (!bridge) {
      setNotice({ kind: "error", message: t("settings.error.autoUpdateUnavailable") });
      return;
    }
    void runUpdateAction("check", () => bridge.checkForUpdates());
  };

  const downloadUpdate = () => {
    const bridge = desktopBridge();
    if (!bridge) {
      setNotice({ kind: "error", message: t("settings.error.autoUpdateUnavailable") });
      return;
    }
    void runUpdateAction("download", () => bridge.downloadUpdate());
  };

  const skipUpdate = () => {
    const bridge = desktopBridge();
    if (!bridge) {
      setNotice({ kind: "error", message: t("settings.error.autoUpdateUnavailable") });
      return;
    }
    void runUpdateAction("skip", () => bridge.skipUpdate());
  };

  const snoozeUpdate = () => {
    const bridge = desktopBridge();
    if (!bridge) {
      setNotice({ kind: "error", message: t("settings.error.autoUpdateUnavailable") });
      return;
    }
    void runUpdateAction("snooze", () => bridge.snoozeUpdate(updateSnoozeMinutes));
  };

  const installUpdate = async () => {
    if (updateActionBusy) return;
    const bridge = desktopBridge();
    if (!bridge) {
      setNotice({ kind: "error", message: t("settings.error.autoUpdateUnavailable") });
      return;
    }
    setPendingConfirmation(null);
    setUpdateActionBusy("install");
    const seqAtStart = updateEventSeqRef.current;
    try {
      const result = await bridge.installUpdate();
      if (!result.accepted) {
        if (result.snapshot) {
          if (updateEventSeqRef.current === seqAtStart) setUpdateStatus(result.snapshot);
        } else {
          setNotice({ kind: "error", message: t("settings.error.updateNotReady") });
        }
      }
    } catch (error) {
      setNotice({ kind: "error", message: updateBridgeErrorMessage(error, t("settings.error.startUpdate"), t) });
    } finally {
      setUpdateActionBusy(null);
    }
  };

  const restoreDefaults = async () => {
    if (busyAction) return;
    setBusyAction("restore-defaults");
    setNotice(null);
    const demoObjectUrl = demoMode ? currentSettings.customBackgroundUrl : null;
    try {
      if (demoMode) {
        await publishSettings({
          ...currentSettings,
          ...restoreDefaultsPatch,
          customBackgroundUrl: null,
          updatedAt: new Date().toISOString(),
        });
      } else {
        if (currentSettings.customBackgroundUrl) {
          const withoutBackground = await api.removeBackground();
          await publishSettings(withoutBackground);
        }
        const next = await api.updateSettings(restoreDefaultsPatch);
        await publishSettings(next);
      }
      if (demoObjectUrl) revokeDemoObjectUrl(demoObjectUrl);
      setNotice({ kind: "success", message: demoMode ? t("settings.defaults.appliedToDemo") : t("settings.defaults.restored") });
    } catch (error) {
      setNotice({ kind: "error", message: errorMessage(error, t("settings.error.restoreDefaults"), t) });
    } finally {
      setBusyAction(null);
    }
  };

  const hasCustomBackground = Boolean(currentSettings.customBackgroundUrl);

  const updateControlsBusy = controlsBusy || Boolean(updateActionBusy);
  const confirmation = pendingConfirmation ? settingsConfirmationCopy(t, pendingConfirmation, pendingFullAccess?.patch) : null;
  const selectCategory = useCallback((next: SettingsCategoryId) => {
    if (next === activeCategory) return;
    setSearchDestination(null);
    setActiveCategory(next);
    // A category switch is a fresh browsing context: entering it starts at the
    // top instead of carrying over the previous panel's scroll offset. Direct
    // scrollTop assignment keeps the reset instant (and testable in jsdom).
    if (settingsBody.current) settingsBody.current.scrollTop = 0;
  }, [activeCategory]);

  const navigateToTarget = (categoryId: SettingsCategoryId, { targetId, tab }: MatchedSearchItem) => {
    selectCategory(categoryId);
    setSearchDestination({ categoryId, targetId, tab });
  };

  const toolsTabRequest = useMemo(() => {
    const tab = searchDestination?.tab;
    if (searchDestination?.categoryId === "mcp" && (tab === "builtin" || tab === "mcp")) return { tab };
  }, [searchDestination]);
  const connectionsTabRequest = useMemo(() => {
    const tab = searchDestination?.tab;
    if (searchDestination?.categoryId === "connections" && tab && tab !== "builtin") return { tab };
  }, [searchDestination]);

  useLayoutEffect(() => {
    if (!searchDestination || searchDestination.categoryId !== activeCategory) return;
    let target: HTMLElement | null = null;
    // Scroll after the destination panel and any requested tab have rendered.
    const frame = requestAnimationFrame(() => {
      const panel = settingsBody.current?.querySelector<HTMLElement>("#settings-active-panel");
      if (!panel) return;
      const anchor = searchDestination.targetId ? document.getElementById(searchDestination.targetId) : null;
      target = anchor && panel.contains(anchor) ? anchor : panel;
      if (target.tabIndex < 0) target.tabIndex = -1;
      target.classList.add("settings-search-target");
      target.focus({ preventScroll: true });
      if (document.activeElement !== target) panel.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: "nearest" });
    });
    return () => {
      cancelAnimationFrame(frame);
      target?.classList.remove("settings-search-target");
    };
  }, [activeCategory, searchDestination]);

  // The record keys are the full category set, so TypeScript rejects a nav
  const panels: Record<SettingsCategoryId, ReactNode> = {
    data: <SettingsDataPanel demoMode={demoMode} onOverlayOpenChange={setDataOverlayOpen} />,
    language: (
      <SettingsLanguagePanel
        t={t}
        locales={locales}
        activeLocale={activeLocale}
        controlsBusy={controlsBusy}
        changeLocale={changeLocale}
      />
    ),
    appearance: (
      <SettingsAppearanceSection
        t={t}
        currentSettings={currentSettings}
        controlsBusy={controlsBusy}
        busyAction={busyAction}
        demoMode={demoMode}
        intensityDraft={intensityDraft}
        hasCustomBackground={hasCustomBackground}
        applyOptimisticSettings={applyOptimisticSettings}
        choosePreset={choosePreset}
        setIntensityDraft={setIntensityDraft}
        commitIntensity={commitIntensity}
        chooseCustomBackground={chooseCustomBackground}
        uploadBackground={uploadBackground}
        resetConfirmClosing={resetConfirmClosing}
        setPendingConfirmation={setPendingConfirmation}
        uploadButtonRef={uploadButton}
      />
    ),
    notifications: (
      <SettingsNotificationsPanel
        t={t}
        currentSettings={currentSettings}
        controlsBusy={controlsBusy}
        busyAction={busyAction}
        applyOptimisticSettings={applyOptimisticSettings}
        testNotification={testNotification}
        previewSound={previewSound}
      />
    ),
    desktop: (
      <SettingsDesktopPanel
        t={t}
        currentSettings={currentSettings}
        controlsBusy={controlsBusy}
        updateControlsBusy={updateControlsBusy}
        updateStatus={updateStatus}
        updatePresentation={updatePresentation}
        updateActionBusy={updateActionBusy}
        updateSnoozeMinutes={updateSnoozeMinutes}
        setUpdateSnoozeMinutes={setUpdateSnoozeMinutes}
        checkForUpdates={checkForUpdates}
        downloadUpdate={downloadUpdate}
        skipUpdate={skipUpdate}
        snoozeUpdate={snoozeUpdate}
        applyOptimisticSettings={applyOptimisticSettings}
        resetConfirmClosing={resetConfirmClosing}
        setPendingConfirmation={setPendingConfirmation}
      />
    ),
    sync: (
      <SettingsSyncPanel
        t={t}
        currentSettings={currentSettings}
        controlsBusy={controlsBusy}
        applyOptimisticSettings={applyOptimisticSettings}
      />
    ),
    filters: (
      <FilterRulesSection
        accounts={accounts}
        demoMode={demoMode}
        overlayHostRef={settingsBackdrop}
        onOverlayOpenChange={setFiltersOverlayOpen}
      />
    ),
    models: (
      <SettingsModelsSection
        t={t}
        demoMode={demoMode}
        initialProviders={agentProviderSeed?.providers ?? []}
        initialDefaultProviderId={agentProviderSeed?.defaultProviderId ?? null}
        onProvidersChanged={(providers) => onAgentProviderListChanged?.(providers)}
        onOverlayOpenChange={setModelsOverlayOpen}
        onBusyChange={setModelsBusy}
        overlayHostRef={settingsBackdrop}
      />
    ),
    mcp: (
      <SettingsToolsSection
        t={t}
        demoMode={demoMode}
        currentSettings={currentSettings}
        tabRequest={toolsTabRequest}
        onSelectCategory={selectCategory}
        onOverlayOpenChange={setModelsOverlayOpen}
        onBusyChange={setModelsBusy}
        overlayHostRef={settingsBackdrop}
      />
    ),
    connections: (
      <SettingsConnectionsSection
        t={t}
        formatDate={formatDate}
        accounts={accounts}
        currentSettings={currentSettings}
        tabRequest={connectionsTabRequest}
        controlsBusy={controlsBusy}
        demoMode={demoMode}
        applyOptimisticSettings={applyOptimisticSettings}
        requestAccessLevelChange={requestAccessLevelChange}
        onOverlayOpenChange={setConnectionsOverlayOpen}
        onBusyChange={setConnectionsBusy}
        overlayHostRef={settingsBackdrop}
      />
    ),
    agent: (
      <SettingsAgentSection
        t={t}
        accounts={accounts}
        currentSettings={currentSettings}
        controlsBusy={controlsBusy}
        demoMode={demoMode}
        openModelSettings={openModelsCategory}
        openConnectionsSettings={openConnectionsCategory}
        requestAccessLevelChange={requestAccessLevelChange}
        applyOptimisticSettings={applyOptimisticSettings}
        setAutoReplyDialogOpen={setAutoReplyDialogOpen}
        setAutoReplyDecisionsOpen={setAutoReplyDecisionsOpen}
        setMemoryDialogOpen={setMemoryDialogOpen}
        setAutoReplySandboxOpen={setAutoReplySandboxOpen}
        overlayHostRef={settingsBackdrop}
        panelHostRef={settingsDialog}
      />
    ),
    translation: (
      <SettingsTranslationSection
        t={t}
        controlsBusy={controlsBusy}
        busyAction={busyAction}
        demoMode={demoMode}
        {...translationSectionProps}
        resetConfirmClosing={resetConfirmClosing}
        setPendingConfirmation={setPendingConfirmation}
      />
    ),
  };

  return (
    <div ref={settingsBackdrop} className={`modal-backdrop settings-backdrop${closing ? " closing" : ""}`} role="presentation" onMouseDown={(event) => event.target === event.currentTarget && requestClose()}>
      <section ref={settingsDialog} className={`modal-card settings-modal${closing ? " closing" : ""}`} role="dialog" aria-modal="true" aria-labelledby="settings-title" tabIndex={-1}>
        <header className="modal-heading settings-heading">
          <h2 id="settings-title">{t("settings.title")}</h2>
          <button
            className="icon-button"
            type="button"
            aria-label={t("common.close")}
            disabled={closeBlocked}
            data-tooltip={closeBlockedHint ?? t("common.close")}
            onClick={requestClose}
          >
            <X size={18} />
          </button>
        </header>

        <div className="settings-layout">
          <SettingsNavigation
            activeCategory={activeCategory}
            isDesktopRuntime={isDesktopRuntime}
            demoMode={demoMode}
            inputRef={searchInputRef}
            onSelectCategory={selectCategory}
            onSearchSelect={navigateToTarget}
          />
          <div className="settings-body" ref={settingsBody}>
            <FormNotice notice={notice} onDismiss={() => setNotice(null)} />
            <div
              className="settings-panel"
              key={activeCategory}
              role="region"
              id="settings-active-panel"
              aria-label={t(settingsCategoryLabelKeys[activeCategory])}
              tabIndex={-1}
            >
              {panels[activeCategory]}
            </div>
          </div>
        </div>

        <footer className="settings-footer">
          <button className="secondary-button" type="button" disabled={controlsBusy} onClick={() => { resetConfirmClosing(); setPendingConfirmation("restore-defaults"); }}>
            {busyAction === "restore-defaults" ? <LoaderCircle className="spin" size={15} /> : <Undo2 size={15} />}{t("settings.defaults.restore")}
          </button>
          <button className="primary-button" type="button" disabled={closeBlocked} data-tooltip={closeBlockedHint ?? undefined} onClick={requestClose}>{t("settings.done")}</button>
        </footer>
      </section>
      {pendingConfirmation && confirmation && (
        <div className={`modal-backdrop confirmation-backdrop${confirmClosing ? " closing" : ""}`} role="presentation" onMouseDown={(event) => event.target === event.currentTarget && requestConfirmClose()}>
          <section ref={confirmationDialog} className={`confirmation-card${confirmClosing ? " closing" : ""}`} role="alertdialog" aria-modal="true" aria-labelledby="settings-confirmation-title" aria-describedby="settings-confirmation-description" tabIndex={-1}>
            <span className="eyebrow">{t("settings.confirmation.eyebrow")}</span>
            <h3 id="settings-confirmation-title">{confirmation.title}</h3>
            <p id="settings-confirmation-description">{confirmation.description}</p>
            <div className="confirmation-actions">
              <button className="secondary-button" type="button" data-dialog-initial-focus disabled={controlsBusy} onClick={requestConfirmClose}>{t("common.cancel")}</button>
              <button
                className={pendingConfirmation === "install-update" ? "primary-button" : "secondary-button danger-button"}
                type="button"
                disabled={controlsBusy}
                onClick={() => {
                  const action = pendingConfirmation;
                  setPendingConfirmation(null);
                  setPendingFullAccess(null);
                  if (action === "clear-background") void clearCustomBackground();
                  else if (action === "install-update") void installUpdate();
                  else if (action === "remove-translation-configuration") void removeTranslationConfiguration();
                  else if (action === "remove-translation-api-key") void removeTranslationApiKey();
                  else if (action === "discard-translation-changes-and-open-models") {
                    discardTranslationDraft();
                    selectCategory("models");
                  }
                  else if (action === "discard-translation-changes") onClose();
                  else if (action === "enable-full-access" && pendingFullAccess) void applyOptimisticSettings(pendingFullAccess.patch, pendingFullAccess.successMessage);
                  else void restoreDefaults();
                }}
              >
                {pendingConfirmation === "install-update" ? <RotateCcw size={14} /> : pendingConfirmation === "remove-translation-configuration" ? <Trash2 size={14} /> : pendingConfirmation === "remove-translation-api-key" ? <KeyRound size={14} /> : pendingConfirmation === "enable-full-access" ? <Zap size={14} /> : pendingTranslationDiscard ? <X size={14} /> : null}
                {confirmation.action}
              </button>
            </div>
          </section>
        </div>
      )}
      {backgroundUploadError && (
        <div className={`modal-backdrop settings-alert-backdrop${alertClosing ? " closing" : ""}`} role="presentation" onMouseDown={(event) => event.target === event.currentTarget && requestAlertClose()}>
          <section ref={backgroundAlert} className={`settings-alert-card${alertClosing ? " closing" : ""}`} role="alertdialog" aria-modal="true" aria-labelledby="background-upload-error-title" aria-describedby="background-upload-error-description" tabIndex={-1}>
            <span className="eyebrow">{t("settings.background.alertEyebrow")}</span>
            <h3 id="background-upload-error-title">{t("settings.background.alertTitle")}</h3>
            <p id="background-upload-error-description">{backgroundUploadError}</p>
            <div className="settings-alert-actions">
              <button className="primary-button" type="button" onClick={requestAlertClose}>{t("settings.background.alertDismiss")}</button>
            </div>
          </section>
        </div>
      )}
      {autoReplyDialogOpen && (
        <AutoReplyPendingDialog
          accounts={accounts}
          onClose={() => setAutoReplyDialogOpen(false)}
          fallbackFocusRef={settingsDialog}
        />
      )}
      {autoReplyDecisionsOpen && (
        <AutoReplyDecisionsDialog
          accounts={accounts}
          onClose={() => setAutoReplyDecisionsOpen(false)}
          fallbackFocusRef={settingsDialog}
        />
      )}
      {memoryDialogOpen && (
        <AgentMemoryDialog
          accounts={accounts}
          onClose={() => setMemoryDialogOpen(false)}
          fallbackFocusRef={settingsDialog}
        />
      )}
      {autoReplySandboxOpen && (
        <AutoReplySandboxDialog
          t={t}
          onClose={() => setAutoReplySandboxOpen(false)}
          fallbackFocusRef={settingsDialog}
        />
      )}
    </div>
  );
}
