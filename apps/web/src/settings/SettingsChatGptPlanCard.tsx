import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot,
  CircleHelp,
  ExternalLink,
  LoaderCircle,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { api } from "../api";
import { desktopBridge } from "../desktop";
import type { Translate } from "../i18n";
import type { ChatGptPlanCredentialQuarantine, ChatGptPlanCredentialSummary } from "../agentTypes";

type Props = {
  t: Translate;
};

function credentialLabel(item: ChatGptPlanCredentialSummary): string {
  return item.email ?? item.subject;
}

function statusKey(item: ChatGptPlanCredentialSummary): string {
  return `agent.chatgptPlan.status.${item.status}`;
}

export default function SettingsChatGptPlanCard({ t }: Props) {
  const [items, setItems] = useState<ChatGptPlanCredentialSummary[]>([]);
  const [quarantined, setQuarantined] = useState<ChatGptPlanCredentialQuarantine[]>([]);
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [consentPendingId, setConsentPendingId] = useState<string | null>(null);
  const [disconnectPendingId, setDisconnectPendingId] = useState<string | null>(null);
  const [quarantinePendingId, setQuarantinePendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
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
    try {
      const result = await api.chatGptPlanCredentials();
      if (!mountedRef.current) return;
      setItems(result.items);
      setQuarantined(result.quarantined ?? []);
      setError(null);
    } catch (loadError) {
      if (!mountedRef.current) return;
      setError(loadError instanceof Error ? loadError.message : t("agent.chatgptPlan.errors.load"));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const pollAttempt = useCallback(async (attemptId: string) => {
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      if (!mountedRef.current) return;
      if (Date.now() > deadline) {
        setError(t("agent.chatgptPlan.errors.timeout"));
        setConnecting(false);
        popupRef.current?.close();
        return;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1_000));
      if (!mountedRef.current) return;
      let attempt;
      try {
        attempt = (await api.chatGptPlanAttempt(attemptId)).attempt;
      } catch (pollError) {
        setError(pollError instanceof Error ? pollError.message : t("agent.chatgptPlan.errors.connect"));
        setConnecting(false);
        popupRef.current?.close();
        return;
      }
      if (attempt.status === "completed") {
        popupRef.current?.close();
        popupRef.current = null;
        setConnecting(false);
        await load();
        return;
      }
      if (attempt.status === "failed") {
        popupRef.current?.close();
        popupRef.current = null;
        setConnecting(false);
        setError(attempt.message || t("agent.chatgptPlan.errors.connect"));
        return;
      }
    }
  }, [load, t]);

  const connect = useCallback(async (credentialId?: string) => {
    if (connecting) return;
    setError(null);
    setConnecting(true);
    // Open synchronously so browsers do not block the popup after the API call.
    const popup = desktopBridge() ? null : window.open("", "nami-mail-chatgpt-plan", "popup,width=560,height=760");
    popupRef.current = popup;
    try {
      const attempt = await api.startChatGptPlanConnect(credentialId);
      if (!mountedRef.current) return;
      if (popup) {
        popup.opener = null;
        popup.location.replace(attempt.authorizationUrl);
      } else if (desktopBridge()) {
        // Electron's window-open handler sends this URL to the system browser.
        window.open(attempt.authorizationUrl, "_blank", "noopener,noreferrer");
      } else {
        throw new Error(t("agent.chatgptPlan.errors.popupBlocked"));
      }
      await pollAttempt(attempt.attemptId);
    } catch (connectError) {
      popup?.close();
      popupRef.current = null;
      if (!mountedRef.current) return;
      setConnecting(false);
      setError(connectError instanceof Error ? connectError.message : t("agent.chatgptPlan.errors.connect"));
    }
  }, [connecting, pollAttempt, t]);

  const toggleConsent = useCallback(async (item: ChatGptPlanCredentialSummary, enabled: boolean) => {
    setConsentPendingId(item.id);
    setError(null);
    try {
      const result = await api.setChatGptPlanConsent(item.id, enabled);
      if (!mountedRef.current) return;
      setItems((current) => current.map((entry) => entry.id === item.id ? result.item : entry));
    } catch (consentError) {
      if (!mountedRef.current) return;
      setError(consentError instanceof Error ? consentError.message : t("agent.chatgptPlan.errors.consent"));
    } finally {
      if (mountedRef.current) setConsentPendingId(null);
    }
  }, [t]);

  const disconnect = useCallback(async (item: ChatGptPlanCredentialSummary) => {
    setDisconnectPendingId(item.id);
    setError(null);
    try {
      const result = await api.disconnectChatGptPlan(item.id);
      if (!mountedRef.current) return;
      if (result.revokedRemote) {
        setItems((current) => current.filter((entry) => entry.id !== item.id));
      } else {
        // The local row is already unusable; remote revocation can be retried
        // from the same button after a network failure.
        await load();
        if (!mountedRef.current) return;
        setError((current) => current ?? t("agent.chatgptPlan.errors.revokePending"));
      }
    } catch (disconnectError) {
      if (!mountedRef.current) return;
      setError(disconnectError instanceof Error ? disconnectError.message : t("agent.chatgptPlan.errors.disconnect"));
    } finally {
      if (mountedRef.current) setDisconnectPendingId(null);
    }
  }, [load, t]);

  const deleteQuarantined = useCallback(async (entry: ChatGptPlanCredentialQuarantine) => {
    setQuarantinePendingId(entry.id);
    setError(null);
    try {
      await api.deleteQuarantinedChatGptPlan(entry.id);
      if (!mountedRef.current) return;
      setQuarantined((current) => current.filter((item) => item.id !== entry.id));
    } catch (deleteError) {
      if (!mountedRef.current) return;
      setError(deleteError instanceof Error ? deleteError.message : t("agent.chatgptPlan.errors.deleteQuarantined"));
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
        <Bot size={16} />
        <div>
          <span id="models-chatgpt-plan-title">
            {t("agent.chatgptPlan.title")}
            <span
              className="field-help-icon"
              data-tooltip={t("agent.chatgptPlan.description")}
              aria-label={t("agent.chatgptPlan.description")}
              tabIndex={0}
            >
              <CircleHelp size={12} aria-hidden="true" />
            </span>
          </span>
        </div>
      </div>

      {loading && items.length === 0 && quarantined.length === 0 && (
        <p className="settings-empty" role="status">
          <LoaderCircle className="spin" size={14} aria-hidden="true" />
          {t("agent.chatgptPlan.loading")}
        </p>
      )}
      {!loading && items.length === 0 && (
        <p className="settings-empty" role="status">{t("agent.chatgptPlan.empty")}</p>
      )}

      {items.map((item) => {
        const consentBusy = consentPendingId === item.id;
        const disconnectBusy = disconnectPendingId === item.id;
        const needsReconnect = item.status === "reauth_required";
        return (
          <div
            key={item.id}
            className="setting-row"
            data-chatgpt-plan-credential={item.id}
            data-status={item.status}
          >
            <div>
              <strong>
                {credentialLabel(item)}
                <span className={`settings-model-badge${needsReconnect ? " disabled" : ""}`}>
                  {t(statusKey(item))}
                </span>
              </strong>
              <span>
                {t("agent.chatgptPlan.connectedAt", { date: new Date(item.createdAt).toLocaleString() })}
              </span>
              <label className="settings-chatgpt-plan-consent">
                <input
                  type="checkbox"
                  checked={item.backgroundAutoReplyConsentAt !== null}
                  disabled={consentBusy || disconnectBusy}
                  onChange={(event) => void toggleConsent(item, event.target.checked)}
                />
                <span>
                  {t("agent.chatgptPlan.backgroundConsent")}
                  <small>{t("agent.chatgptPlan.backgroundConsentDescription")}</small>
                </span>
              </label>
              {item.lastError && (
                <span className="settings-model-delete-note">{item.lastError.message}</span>
              )}
            </div>
            <div className="settings-row-actions">
              <a
                className="secondary-button"
                href="https://chatgpt.com/settings/usage"
                target="_blank"
                rel="noreferrer"
              >
                <ExternalLink size={13} />
                {t("agent.chatgptPlan.usage")}
              </a>
              <button
                className="secondary-button"
                type="button"
                disabled={connecting || consentBusy || disconnectBusy}
                onClick={() => void connect(item.id)}
              >
                {connecting ? <LoaderCircle className="spin" size={13} /> : <RefreshCw size={13} />}
                {t("agent.chatgptPlan.reconnect")}
              </button>
              <button
                className="secondary-button danger-button"
                type="button"
                disabled={connecting || consentBusy || disconnectBusy}
                onClick={() => void disconnect(item)}
              >
                {disconnectBusy ? <LoaderCircle className="spin" size={13} /> : <Trash2 size={13} />}
                {t("agent.chatgptPlan.disconnect")}
              </button>
            </div>
          </div>
        );
      })}

      {quarantined.length > 0 && (
        <div data-chatgpt-plan-quarantine>
          <p className="settings-empty" role="status">{t("agent.chatgptPlan.quarantine.title")}</p>
          <p className="settings-empty">{t("agent.chatgptPlan.quarantine.description")}</p>
          {quarantined.map((entry) => {
            const deleteBusy = quarantinePendingId === entry.id;
            return (
              <div key={entry.id} className="setting-row" data-chatgpt-plan-quarantined={entry.id}>
                <div>
                  <strong>{entry.id}</strong>
                  <span>{t(`agent.chatgptPlan.quarantine.reason.${entry.reason}`)}</span>
                </div>
                <div className="settings-row-actions">
                  <button
                    className="secondary-button danger-button"
                    type="button"
                    disabled={deleteBusy}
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

      <div className="settings-inline-actions">
        <button
          className="secondary-button"
          type="button"
          disabled={connecting}
          onClick={() => void connect()}
        >
          {connecting ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />}
          {connecting ? t("agent.chatgptPlan.connecting") : t("agent.chatgptPlan.connect")}
        </button>
      </div>

      {error && <p className="settings-empty" role="alert">{error}</p>}
    </section>
  );
}
