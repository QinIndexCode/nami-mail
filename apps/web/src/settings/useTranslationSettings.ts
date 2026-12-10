import { useEffect, useState } from "react";
import { api, type TranslationConfiguration, type TranslationProviderId } from "../api";
import type { Notice } from "../FormNotice";
import type { Translate } from "../i18n";
import {
  hasUnsavedTranslationConfiguration,
  translationOrderErrorMessage,
  translationConfigurationErrorMessage,
} from "../translationPresentation";

type TranslationOrder = Pick<TranslationConfiguration, "primary" | "backup">;

function savedOrder(configuration: TranslationConfiguration | null): TranslationOrder {
  return {
    primary: configuration?.primary ?? "google",
    backup: configuration?.backup ?? "mymemory",
  };
}

export type TranslationSettingsOptions = {
  demoMode: boolean;
  /** The modal's single busy slot; every request below claims and releases it. */
  busyAction: string | null;
  setBusyAction: (action: string | null) => void;
  /** A retry must yield to any action already running in the modal. */
  controlsBusy: boolean;
  setNotice: (notice: Notice) => void;
  t: Translate;
  onTranslationConfigurationChanged?: () => void | Promise<void>;
};

export function useTranslationSettings({
  demoMode,
  busyAction,
  setBusyAction,
  controlsBusy,
  setNotice,
  t,
  onTranslationConfigurationChanged,
}: TranslationSettingsOptions) {
  const [configuration, setConfiguration] = useState<TranslationConfiguration | null>(null);
  const [loading, setLoading] = useState(!demoMode);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [endpoint, setEndpoint] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiKeyVisible, setApiKeyVisible] = useState(false);
  const [timeoutMs, setTimeoutMs] = useState(25_000);
  const [orderDraft, setOrderDraft] = useState<TranslationOrder | null>(null);
  const order = orderDraft ?? savedOrder(configuration);

  useEffect(() => {
    if (demoMode) {
      setLoading(false);
      setConfiguration(null);
      setError(null);
      return undefined;
    }
    let active = true;
    setLoading(true);
    setError(null);
    void api.translationConfiguration().then((next) => {
      if (!active) return;
      setConfiguration(next);
      setEndpoint(next.endpoint);
      setApiKey("");
      setApiKeyVisible(false);
      setTimeoutMs(next.timeoutMs);
      setOrderDraft(null);
    }).catch((cause: unknown) => {
      if (!active) return;
      setConfiguration(null);
      setError(cause);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
    // Do not overwrite an unsaved service address, API key, or timeout when
    // the user changes the interface language while this dialog remains open.
  }, [demoMode, loadAttempt]);

  const resetCustomDraft = (next: TranslationConfiguration) => {
    setEndpoint(next.endpoint);
    setTimeoutMs(next.timeoutMs);
    setApiKey("");
    setApiKeyVisible(false);
  };

  const notifyConfigurationChanged = async (successMessage: string) => {
    await onTranslationConfigurationChanged?.();
    setNotice({ kind: "success", message: successMessage });
  };

  const discardDraft = () => {
    if (!configuration) return;
    resetCustomDraft(configuration);
    setOrderDraft(null);
  };

  const selectPrimary = (primary: TranslationProviderId) => {
    setOrderDraft((draft) => {
      const current = draft ?? savedOrder(configuration);
      return { primary, backup: primary === current.backup ? current.primary : current.backup };
    });
  };

  const selectBackup = (backup: TranslationProviderId) => {
    setOrderDraft((draft) => {
      const current = draft ?? savedOrder(configuration);
      return backup === current.primary ? draft : { ...current, backup };
    });
  };

  const retryLoad = () => {
    if (loading || controlsBusy) return;
    setLoadAttempt((attempt) => attempt + 1);
  };

  const saveOrder = async () => {
    if (busyAction || !configuration) return;
    setBusyAction("translation-order");
    setNotice(null);
    try {
      const next = await api.updateTranslationConfiguration(order);
      setConfiguration(next);
      setOrderDraft(null);
      await notifyConfigurationChanged(t("settings.translation.orderSaved"));
    } catch (cause) {
      setNotice({ kind: "error", message: translationOrderErrorMessage(cause, t) });
    } finally {
      setBusyAction(null);
    }
  };

  const save = async () => {
    if (busyAction || !configuration) return;
    const trimmedEndpoint = endpoint.trim();
    if (!trimmedEndpoint) {
      setNotice({ kind: "error", message: t("settings.translation.endpointRequired") });
      return;
    }
    setBusyAction("translation-configuration");
    setNotice(null);
    try {
      const next = await api.updateTranslationConfiguration({
        endpoint: trimmedEndpoint,
        timeoutMs: Number(timeoutMs),
        ...(apiKey.trim() ? { apiKey } : {}),
      });
      setConfiguration(next);
      resetCustomDraft(next);
      await notifyConfigurationChanged(t("settings.translation.saved"));
    } catch (cause) {
      setNotice({ kind: "error", message: translationConfigurationErrorMessage(cause, t) });
    } finally {
      setBusyAction(null);
    }
  };

  const remove = async () => {
    if (busyAction || !configuration) return;
    setBusyAction("translation-configuration-remove");
    setNotice(null);
    try {
      const next = await api.removeTranslationConfiguration();
      setConfiguration(next);
      resetCustomDraft(next);
      if (!next.endpoint) {
        setOrderDraft((draft) => {
          if (draft?.primary === "custom") return { primary: draft.backup === "google" ? "mymemory" : "google", backup: draft.backup };
          if (draft?.backup === "custom") return { primary: draft.primary, backup: draft.primary === "google" ? "mymemory" : "google" };
          return draft;
        });
      }
      await notifyConfigurationChanged(t("settings.translation.removed"));
    } catch (cause) {
      setNotice({ kind: "error", message: translationConfigurationErrorMessage(cause, t) });
    } finally {
      setBusyAction(null);
    }
  };

  const removeApiKey = async () => {
    if (busyAction || !configuration) return;
    setBusyAction("translation-configuration-remove-key");
    setNotice(null);
    try {
      const next = await api.updateTranslationConfiguration({ clearApiKey: true });
      setConfiguration(next);
      setApiKey("");
      setApiKeyVisible(false);
      await notifyConfigurationChanged(t("settings.translation.keyRemoved"));
    } catch (cause) {
      setNotice({ kind: "error", message: translationConfigurationErrorMessage(cause, t) });
    } finally {
      setBusyAction(null);
    }
  };

  const hasUnsavedDraft = hasUnsavedTranslationConfiguration(configuration, {
    endpoint,
    apiKey,
    timeoutMs,
    ...order,
  });
  const needsReplacementKey = Boolean(
    configuration?.source === "environment"
    && configuration.apiKeyConfigured
    && !apiKey.trim(),
  );
  const apiKeyHint = configuration?.configurationError
    ? t("settings.translation.apiKeyRecoveryHint")
    : configuration?.source === "environment" && configuration.apiKeyConfigured
      ? t("settings.translation.apiKeyEnvironmentHint")
      : configuration?.apiKeyConfigured
        ? t("settings.translation.apiKeyHint")
        : t("settings.translation.apiKeyOptionalHint");

  return {
    translationConfiguration: configuration,
    translationConfigurationLoading: loading,
    translationConfigurationError: error,
    translationEndpoint: endpoint,
    setTranslationEndpoint: setEndpoint,
    translationApiKey: apiKey,
    setTranslationApiKey: setApiKey,
    translationApiKeyVisible: apiKeyVisible,
    setTranslationApiKeyVisible: setApiKeyVisible,
    translationTimeoutMs: timeoutMs,
    setTranslationTimeoutMs: setTimeoutMs,
    translationPrimary: order.primary,
    setTranslationPrimary: selectPrimary,
    translationBackup: order.backup,
    setTranslationBackup: selectBackup,
    hasUnsavedTranslationDraft: hasUnsavedDraft,
    discardTranslationDraft: discardDraft,
    translationConfigurationNeedsReplacementKey: needsReplacementKey,
    translationApiKeyHint: apiKeyHint,
    saveTranslationOrder: saveOrder,
    saveTranslationConfiguration: save,
    retryTranslationConfigurationLoad: retryLoad,
    removeTranslationConfiguration: remove,
    removeTranslationApiKey: removeApiKey,
  };
}
