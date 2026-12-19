import { useCallback, useEffect, useRef, useState } from "react";
import {
  CircleUserRound,
  ExternalLink,
  LoaderCircle,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { api } from "../api";
import { LOCAL_SERVICE_TIMEOUT_MESSAGE, LOCAL_SERVICE_UNREACHABLE_MESSAGE } from "../apiTransport";
import { desktopBridge } from "../desktop";
import ThemedSelect from "../ThemedSelect";
import type { Translate } from "../i18n";
import type { AgentProviderSummary, ChatGptPlanConnectStart, ChatGptPlanCredentialQuarantine, ChatGptPlanCredentialSummary } from "../agentTypes";
import type { ChatGptPlanModel } from "../chatGptPlanApi";
import { SettingsFieldHelp } from "./SettingsUIComponents";
import { ModelFeedbackLine } from "./SettingsModelDialog";

type Props = {
  t: Translate;
  providers?: readonly AgentProviderSummary[];
  onProvidersChanged?: () => void | Promise<void>;
};

function credentialLabel(item: ChatGptPlanCredentialSummary): string {
  return item.email ?? item.subject;
}

function statusKey(item: ChatGptPlanCredentialSummary): string {
  return `agent.chatgptPlan.status.${item.status}`;
}

const GENERIC_TRANSPORT_ERRORS = new Set([
  "The request failed. Please try again later.",
  LOCAL_SERVICE_UNREACHABLE_MESSAGE,
  LOCAL_SERVICE_TIMEOUT_MESSAGE,
]);

function formatChatGptPlanError(error: unknown, fallbackKey: string, t: Translate): string {
  if (!(error instanceof Error)) return t(fallbackKey);
  const message = error.message.trim();
  if (!message || GENERIC_TRANSPORT_ERRORS.has(message)) return t(fallbackKey);
  return message;
}

function ChatGptPlanModelPicker({ credentialId, disabled, providers, onProvidersChanged, t }: Props & {
  credentialId: string;
  disabled: boolean;
}) {
  const [models, setModels] = useState<ChatGptPlanModel[] | null>(null);
  const [slug, setSlug] = useState("");
  const [pendingModels, setPendingModels] = useState<string[]>([]);
  const [busy, setBusy] = useState<"load" | "add" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selected = models?.find((model) => model.slug === slug);
  const alreadyAdded = pendingModels.includes(slug) || providers?.some((provider) => provider.kind === "chatgpt-plan"
    && provider.credentialId === credentialId && provider.model === slug);

  useEffect(() => {
    if (!providers) return;
    const registered = new Set(providers.filter((provider) => provider.kind === "chatgpt-plan"
      && provider.credentialId === credentialId).map((provider) => provider.model));
    // Keep successful saves reserved until the settings list observes them.
    setPendingModels((current) => {
      const pending = current.filter((model) => !registered.has(model));
      return pending.length === current.length ? current : pending;
    });
  }, [credentialId, providers]);

  const loadModels = async () => {
    setBusy("load");
    setError(null);
    try {
      const { items } = await api.chatGptPlanModels(credentialId);
      setModels(items);
      setSlug((current) => items.some((item) => item.slug === current) ? current : items[0]?.slug ?? "");
    } catch (failure) {
      setError(formatChatGptPlanError(failure, "agent.chatgptPlan.errors.models", t));
    } finally {
      setBusy(null);
    }
  };

  const addModel = async () => {
    if (!selected || alreadyAdded) return;
    setBusy("add");
    setError(null);
    try {
      await api.createAgentProvider({
        kind: "chatgpt-plan",
        credentialId,
        model: selected.slug,
        label: selected.displayName,
        endpoint: "https://api.openai.com/v1",
        timeoutMs: 60_000,
        allowCloudMailContent: false,
        makeDefault: false,
      });
      setPendingModels((current) => [...current, selected.slug]);
      await onProvidersChanged?.();
    } catch (failure) {
      setError(formatChatGptPlanError(failure, "agent.chatgptPlan.errors.addModel", t));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="setting-row chatgpt-plan-row">
        <div>
          <strong>{t("agent.chatgptPlan.models")}</strong>
          {models?.length === 0 && <span role="status">{t("agent.chatgptPlan.noModels")}</span>}
        </div>
        <div className="settings-row-actions">
          <button
            className="secondary-button"
            type="button"
            disabled={disabled || busy !== null}
            onClick={() => void loadModels()}
          >
            {busy === "load" ? <LoaderCircle className="spin" size={13} aria-hidden="true" /> : null}
            {t(models ? "agent.chatgptPlan.refreshModels" : "agent.chatgptPlan.loadModels")}
          </button>
          {models && models.length > 0 && (
            <>
              <ThemedSelect
                id={`chatgpt-plan-model-${credentialId}`}
                containerClassName="connections-compact-select"
                value={slug}
                onValueChange={setSlug}
                disabled={disabled || busy !== null}
                aria-label={t("agent.chatgptPlan.selectModel")}
              >
                {models.map((model) => <option key={model.slug} value={model.slug}>{model.displayName}</option>)}
              </ThemedSelect>
              <button
                className="secondary-button"
                type="button"
                disabled={disabled || busy !== null || alreadyAdded}
                onClick={() => void addModel()}
              >
                {busy === "add" && <LoaderCircle className="spin" size={13} aria-hidden="true" />}
                {t(alreadyAdded ? "agent.chatgptPlan.modelAdded" : "agent.chatgptPlan.addModel")}
              </button>
            </>
          )}
        </div>
      </div>
      {error && (
        <ModelFeedbackLine
          feedback={{ kind: "error", message: error, retry: null }}
          retryLabel={t("agent.providers.retry")}
          onDismiss={() => setError(null)}
          dismissLabel={t("common.close")}
        />
      )}
    </>
  );
}

export default function SettingsChatGptPlanCard({ t, providers, onProvidersChanged }: Props) {
  const [items, setItems] = useState<ChatGptPlanCredentialSummary[]>([]);
  const [quarantined, setQuarantined] = useState<ChatGptPlanCredentialQuarantine[]>([]);
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
  const [disconnectPendingId, setDisconnectPendingId] = useState<string | null>(null);
  const [quarantinePendingId, setQuarantinePendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const popupRef = useRef<Window | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      popupRef.current?.close();
    };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.chatGptPlanCredentials();
      if (!mountedRef.current) return;
      setItems(result.items);
      setQuarantined(result.quarantined ?? []);
      setListError(null);
    } catch (loadError) {
      if (!mountedRef.current) return;
      setListError(formatChatGptPlanError(loadError, "agent.chatgptPlan.errors.load", t));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const pollAttempt = useCallback(async ({ attemptId, expiresAt }: ChatGptPlanConnectStart) => {
    const deadline = Date.parse(expiresAt);
    do {
      await new Promise((resolve) => window.setTimeout(resolve, 1_000));
      if (!mountedRef.current) return;
      const { attempt } = await api.chatGptPlanAttempt(attemptId);
      if (attempt.status === "completed") return;
      if (attempt.status === "failed") {
        const message = attempt.code === "attempt_expired"
          ? t("agent.chatgptPlan.errors.timeout")
          : attempt.message || t("agent.chatgptPlan.errors.connect");
        throw new Error(message);
      }
    } while (mountedRef.current && Date.now() < deadline);
    throw new Error(t("agent.chatgptPlan.errors.timeout"));
  }, [t]);

  const connect = useCallback(async (credentialId?: string) => {
    if (connecting) return;
    setError(null);
    setConnecting(true);
    try {
      const isDesktop = Boolean(desktopBridge());
      // Open synchronously so browsers can use the click's popup permission.
      const popup = isDesktop ? null : window.open("", "nami-mail-chatgpt-plan", "popup,width=560,height=760");
      popupRef.current = popup;
      const attempt = await api.startChatGptPlanConnect(credentialId);
      if (!mountedRef.current) return;
      setAuthorizationUrl(attempt.authorizationUrl);
      if (popup && !popup.closed) {
        popup.opener = null;
        popup.location.replace(attempt.authorizationUrl);
      } else if (isDesktop) {
        // Electron's window-open handler sends this URL to the system browser.
        window.open(attempt.authorizationUrl, "_blank", "noopener,noreferrer");
      }
      await pollAttempt(attempt);
      if (!mountedRef.current) return;
      setAuthorizationUrl(null);
      await load();
      if (mountedRef.current) await onProvidersChanged?.();
    } catch (connectError) {
      if (mountedRef.current) {
        setError(formatChatGptPlanError(connectError, "agent.chatgptPlan.errors.connect", t));
      }
    } finally {
      popupRef.current?.close();
      popupRef.current = null;
      if (mountedRef.current) {
        setAuthorizationUrl(null);
        setConnecting(false);
      }
    }
  }, [connecting, load, onProvidersChanged, pollAttempt, t]);

  const disconnect = useCallback(async (item: ChatGptPlanCredentialSummary) => {
    setDisconnectPendingId(item.id);
    setError(null);
    try {
      const result = await api.disconnectChatGptPlan(item.id);
      if (!mountedRef.current) return;
      if (result.revokedRemote) {
        setItems((current) => current.filter((entry) => entry.id !== item.id));
      } else {
        if (result.item) {
          const pending = result.item;
          setItems((current) => current.map((entry) => entry.id === item.id ? pending : entry));
        } else await load();
        if (!mountedRef.current) return;
        setError(t("agent.chatgptPlan.errors.revokePending"));
      }
      await onProvidersChanged?.();
    } catch (disconnectError) {
      if (!mountedRef.current) return;
      setError(formatChatGptPlanError(disconnectError, "agent.chatgptPlan.errors.disconnect", t));
    } finally {
      if (mountedRef.current) setDisconnectPendingId(null);
    }
  }, [load, onProvidersChanged, t]);

  const deleteQuarantined = useCallback(async (entry: ChatGptPlanCredentialQuarantine) => {
    setQuarantinePendingId(entry.id);
    setError(null);
    try {
      await api.deleteQuarantinedChatGptPlan(entry.id);
      if (!mountedRef.current) return;
      setQuarantined((current) => current.filter((item) => item.id !== entry.id));
    } catch (deleteError) {
      if (!mountedRef.current) return;
      setError(formatChatGptPlanError(deleteError, "agent.chatgptPlan.errors.deleteQuarantined", t));
    } finally {
      if (mountedRef.current) setQuarantinePendingId(null);
    }
  }, [t]);

  return (
    <section
      className="settings-section"
      data-models-card="chatgpt-plan"
      aria-labelledby="models-chatgpt-plan-title"
    >
      <div className="settings-section-title">
        <CircleUserRound size={16} aria-hidden="true" />
        <div>
          <span id="models-chatgpt-plan-title">{t("agent.chatgptPlan.title")}</span>
          <p className="settings-privacy-description">{t("agent.chatgptPlan.description")}</p>
        </div>
        <button className="secondary-button chatgpt-plan-connect" type="button" disabled={connecting} onClick={() => void connect()}>
          <Plus size={14} aria-hidden="true" />{t("agent.chatgptPlan.connect")}
        </button>
      </div>

      {connecting && (
        <div className="setting-row chatgpt-plan-row">
          <div>
            <strong role="status">
              <LoaderCircle className="spin" size={13} aria-hidden="true" />{t("agent.chatgptPlan.connecting")}
            </strong>
          </div>
          {authorizationUrl && (
            <div className="settings-row-actions">
              <a className="secondary-button" href={authorizationUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={13} aria-hidden="true" />{t("agent.chatgptPlan.reopenAuthorization")}
              </a>
            </div>
          )}
        </div>
      )}
      {loading && items.length === 0 && quarantined.length === 0 && (
        <p className="settings-empty" role="status">
          <LoaderCircle className="spin" size={14} aria-hidden="true" />
          {t("agent.chatgptPlan.loading")}
        </p>
      )}
      {!loading && !listError && !connecting && items.length === 0 && quarantined.length === 0 && (
        <p className="settings-empty" role="status">{t("agent.chatgptPlan.empty")}</p>
      )}

      {items.map((item) => {
        const disconnectBusy = disconnectPendingId === item.id;
        const revocationPending = item.status === "disconnecting";
        const usable = item.status === "ready" || item.status === "expiring";
        const actionsBusy = connecting || disconnectPendingId !== null;
        return (
          <div
            key={item.id}
            data-chatgpt-plan-credential={item.id}
            data-status={item.status}
          >
            <div className="setting-row chatgpt-plan-row">
              <div className="chatgpt-plan-identity">
                <strong>{credentialLabel(item)}</strong>
                <span className={`settings-model-badge${usable ? "" : " disabled"}`}>{t(statusKey(item))}</span>
              </div>
              <div className="settings-row-actions">
                {!revocationPending && (
                  <>
                    <a
                      className="secondary-button"
                      href="https://chatgpt.com/settings/usage"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <ExternalLink size={13} aria-hidden="true" />{t("agent.chatgptPlan.usage")}
                    </a>
                    <button className="secondary-button" type="button" disabled={actionsBusy} onClick={() => void connect(item.id)}>
                      <RefreshCw size={13} aria-hidden="true" />{t("agent.chatgptPlan.reconnect")}
                    </button>
                  </>
                )}
                <button className="secondary-button danger-button" type="button" disabled={actionsBusy} onClick={() => void disconnect(item)}>
                  {disconnectBusy ? <LoaderCircle className="spin" size={13} aria-hidden="true" /> : <Trash2 size={13} aria-hidden="true" />}
                  {t(revocationPending ? "agent.chatgptPlan.retryDisconnect" : "agent.chatgptPlan.disconnect")}
                </button>
              </div>
            </div>
            {item.lastError && !revocationPending && <p className="settings-model-delete-note">{item.lastError.message}</p>}
            {usable && (
              <ChatGptPlanModelPicker
                credentialId={item.id}
                providers={providers}
                onProvidersChanged={onProvidersChanged}
                disabled={connecting || disconnectBusy}
                t={t}
              />
            )}
          </div>
        );
      })}

      {quarantined.length > 0 && (
        <div data-chatgpt-plan-quarantine>
          <div className="setting-row">
            <div>
              <strong>
                {t("agent.chatgptPlan.quarantine.title")}
                <SettingsFieldHelp text={t("agent.chatgptPlan.quarantine.description")} />
              </strong>
            </div>
          </div>
          {quarantined.map((entry) => {
            const deleteBusy = quarantinePendingId === entry.id;
            return (
              <div key={entry.id} className="setting-row chatgpt-plan-row" data-chatgpt-plan-quarantined={entry.id}>
                <div>
                  <strong>{entry.id}</strong>
                  <span>{t(`agent.chatgptPlan.quarantine.reason.${entry.reason}`)}</span>
                </div>
                <div className="settings-row-actions">
                  <button
                    className="secondary-button danger-button"
                    type="button"
                    disabled={quarantinePendingId !== null}
                    onClick={() => void deleteQuarantined(entry)}
                  >
                    {deleteBusy ? <LoaderCircle className="spin" size={13} /> : <Trash2 size={13} />}
                    {t("agent.chatgptPlan.quarantine.delete")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {listError && (
        <ModelFeedbackLine feedback={{ kind: "error", message: listError, retry: load }} retryLabel={t("agent.providers.retry")} busy={loading} />
      )}
      {error && (
        <ModelFeedbackLine
          feedback={{ kind: "error", message: error, retry: null }}
          retryLabel={t("agent.providers.retry")}
          onDismiss={() => setError(null)}
          dismissLabel={t("common.close")}
        />
      )}
    </section>
  );
}
