import { useCallback, useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  CircleHelp,
  Cpu,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Star,
  Trash2,
} from "lucide-react";
import type { AgentProviderList, AgentProviderSummary } from "../agentTypes";
import type { Translate } from "../i18n";
import { ModelFeedbackLine } from "./SettingsModelDialog";
import SettingsChatGptPlanCard from "./SettingsChatGptPlanCard";
import SettingsModelProviderDialog from "./SettingsModelProviderDialog";
import { providerVisualState } from "./settings-models";
import { useModelProviders } from "./useSettingsModels";

/**
 * The ChatGPT plan credential surface is an internal foundation: credentials are
 * stored, but no provider or auto-reply path consumes them yet. Keep it out of
 * user builds until consent is enforced at request time.
 */
const CHATGPT_PLAN_SETTINGS_ENABLED = false;

export type SettingsModelsSectionProps = {
  t: Translate;
  /** Demo sessions never reach the local Agent service, so the panel shows the
   *  same in-memory notice the agent category uses instead of fetching. */
  demoMode: boolean;
  /** Seeds the first frame from the App-level bootstrap preload; the list is
   *  still refetched on mount. */
  initialProviders: AgentProviderSummary[];
  initialDefaultProviderId: string | null;
  /** Fired after every save or delete so the host can sync the workspace. */
  onProvidersChanged: (snapshot: AgentProviderList) => void;
  /** A form dialog is stacked over the panel: the host stops closing itself. */
  onOverlayOpenChange?: (open: boolean) => void;
  /** A save or connection check is running: the host guards its own close. */
  onBusyChange?: (busy: boolean) => void;
  /**
   * The settings backdrop. The forms portal into it rather than rendering under
   * the panel — see the note next to the portal call below.
   */
  overlayHostRef: RefObject<HTMLElement | null>;
};

/**
 * Status dots reuse the settings `status-dot` scale, not the agent one. Green
 * means "verified"; amber means "configured but not proven" (or a connection
 * that needs review); red means unusable; grey means switched off.
 */
function providerDotClass(provider: AgentProviderSummary): string {
  const state = providerVisualState(provider);
  if (state === "verified") return "";
  if (state === "configurationComplete" || state === "degraded") return " warning";
  return " error";
}

/** The muted line under a row title: state, where the model runs, and the
 *  connection's identity (model id). A kind this build cannot speak to reports
 *  that instead of the generic "setup incomplete" — the row is not broken, the
 *  build is just older. */
function providerSummary(provider: AgentProviderSummary, t: Translate): string {
  return [
    provider.supported
      ? t(`agent.providers.status.${providerVisualState(provider)}`)
      : t("agent.providers.status.unsupported"),
    provider.cloud ? t("agent.providers.status.cloud") : t("agent.providers.status.local"),
    provider.model,
  ].filter(Boolean).join(" · ");
}

export default function SettingsModelsSection({
  t,
  demoMode,
  initialProviders,
  initialDefaultProviderId,
  onProvidersChanged,
  onOverlayOpenChange,
  onBusyChange,
  overlayHostRef,
}: SettingsModelsSectionProps) {
  const providers = useModelProviders({
    enabled: !demoMode,
    initialProviders,
    initialDefaultProviderId,
    onProvidersChanged: demoMode ? () => undefined : onProvidersChanged,
    t,
  });
  // The settings modal guards its own Escape / backdrop / "done" paths, and its
  // focus trap, on ONE flag reported from here — never one per dialog: with two
  // independent forms mounted, whichever unmounted last would clear a signal the
  // other still needs. The panel's own state is the single source of truth.
  const overlayOpen = providers.editing;
  useEffect(() => {
    onOverlayOpenChange?.(overlayOpen);
    return () => onOverlayOpenChange?.(false);
  }, [overlayOpen, onOverlayOpenChange]);
  // The settings modal must hold still for BOTH kinds of pending work: the form
  // dialogs (which report their own save/check) and the row-level actions —
  // check, set-default, delete — that never go through a dialog but can run for
  // the whole 120 s check timeout. One OR'd flag, for the same reason as above.
  const [dialogBusy, setDialogBusy] = useState(false);
  const panelBusy = dialogBusy || providers.panelBusy;
  useEffect(() => {
    onBusyChange?.(panelBusy);
    return () => onBusyChange?.(false);
  }, [onBusyChange, panelBusy]);
  const reportBusy = useCallback((busy: boolean) => setDialogBusy(busy), []);

  if (demoMode) {
    return (
      <section
        className="settings-section"
        data-settings-nav="models"
        aria-labelledby="models-settings"
      >
        <div className="settings-section-title">
          <Cpu size={16} />
          <div>
            <span id="models-settings">
              {t("settings.nav.models.title")}
              <span
                className="field-help-icon"
                data-tooltip={t("settings.nav.models.description")}
                aria-label={t("settings.nav.models.description")}
                tabIndex={0}
              >
                <CircleHelp size={12} aria-hidden="true" />
              </span>
            </span>
          </div>
        </div>
        <p className="settings-empty" role="status">
          {t("agent.demo.modelsUnavailable")}
        </p>
      </section>
    );
  }

  const providerBusy = providers.saving || providers.checkingId !== null;

  // The two forms are stacked over the panel, so they must not sit inside it.
  // `.settings-panel` runs `animation: .2s both settings-panel-in`, and
  // `fill-mode: both` leaves the animated `transform` at its end value — which
  // the browser resolves to an identity `matrix(...)`, still a value other than
  // `none`. A transformed ancestor becomes the containing block for its
  // `position: fixed` descendants, so a dialog rendered here measured against
  // the panel (787×522 at (592,201) in a 1707×932 window) instead of the
  // window: the backdrop covered only the panel and the card was cropped on
  // every side. The backdrop has no transform, so portalling there lands the
  // dialog in the layer `.confirmation-card` already uses — a sibling of the
  // settings card, above it, unaffected by the panel's animation.
  const formDialogs = (
    <>
      {providers.editing && (
        <SettingsModelProviderDialog t={t} providers={providers} onBusyChange={reportBusy} />
      )}
    </>
  );

  return (
    <>
      {CHATGPT_PLAN_SETTINGS_ENABLED && !demoMode && <SettingsChatGptPlanCard t={t} />}
      <section
        className="settings-section"
        data-settings-nav="models"
        data-models-card="providers"
        aria-labelledby="models-providers-title"
      >
        <div className="settings-section-title">
          <Cpu size={16} />
          <div>
            <span id="models-providers-title">
              {t("agent.providers.title")}
              <span
                className="field-help-icon"
                data-tooltip={t("agent.providers.description")}
                aria-label={t("agent.providers.description")}
                tabIndex={0}
              >
                <CircleHelp size={12} aria-hidden="true" />
              </span>
            </span>
          </div>
        </div>
        {providers.loading && providers.providers.length === 0 && (
          <p className="settings-empty" role="status"><LoaderCircle className="spin" size={14} aria-hidden="true" />{t("agent.providers.loading")}</p>
        )}
        {!providers.loading && providers.providers.length === 0 && (
          <p className="settings-empty" role="status">{t("agent.providers.empty")}<br />{t("agent.providers.emptyDescription")}</p>
        )}
        {providers.providers.map((provider) => {
          const isDefault = provider.id === providers.defaultProviderId;
          const rowDeletePending = providers.deletePendingId === provider.id;
          const rowChecking = providers.checkingId === provider.id;
          // A kind written by a newer build stays listable and deletable but
          // offers nothing else: edit would echo the unknown kind back into a
          // schema this build rejects, and check has no adapter to probe with.
          const unsupported = !provider.supported;
          const decisionOnly = !unsupported && !provider.roles.includes("chat");
          return (
            <div
              key={provider.id}
              className="setting-row"
              data-model-row="provider"
              data-provider-id={provider.id}
              data-default={isDefault ? "true" : "false"}
              data-unsupported={unsupported ? "true" : "false"}
            >
              <div>
                <strong>
                  {provider.label}
                  {isDefault && <span className="settings-model-badge default">{t("agent.providers.status.default")}</span>}
                  {decisionOnly && <span className="settings-model-badge role">{t("agent.providers.roleBadge.decision")}</span>}
                  {unsupported && <span className="settings-model-badge disabled">{t("agent.providers.status.unsupported")}</span>}
                </strong>
                <span>{providerSummary(provider, t)}</span>
              </div>
              <div className="settings-row-actions">
                <span className={`status-dot${unsupported ? " muted" : providerDotClass(provider)}`} aria-hidden="true" />
                {!isDefault && !decisionOnly && !unsupported && (
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={providerBusy}
                    onClick={() => void providers.setDefault(provider)}
                  >
                    <Star size={13} />{t("settings.models.providers.setDefault")}
                  </button>
                )}
                <button
                  className="secondary-button"
                  type="button"
                  disabled={providerBusy || unsupported}
                  onClick={() => void providers.check(provider)}
                >
                  {rowChecking ? <LoaderCircle className="spin" size={13} /> : <RefreshCw size={13} />}
                  {t("agent.providers.check")}
                </button>
                <button
                  className="secondary-button"
                  type="button"
                  disabled={providerBusy || unsupported}
                  data-tooltip={unsupported ? t("agent.providers.unsupportedEditHint") : undefined}
                  onClick={() => providers.startEdit(provider)}
                >
                  <Pencil size={13} />{t("settings.models.edit")}
                </button>
                <button
                  className={`secondary-button danger-button${rowDeletePending ? " settings-model-delete-pending" : ""}`}
                  type="button"
                  disabled={providerBusy}
                  onClick={() => (rowDeletePending ? void providers.confirmDelete(provider.id) : providers.requestDelete(provider.id))}
                >
                  <Trash2 size={13} />{rowDeletePending ? t("agent.providers.deleteConfirm") : t("agent.providers.delete")}
                </button>
              </div>
            </div>
          );
        })}
        {providers.deletePendingId !== null && <p className="settings-model-delete-note">{t("agent.providers.deletePrompt")}</p>}
        <div className="settings-inline-actions">
          <button className="secondary-button" type="button" disabled={providerBusy} onClick={providers.startCreate}>
            <Plus size={15} />{t("agent.providers.new")}
          </button>
        </div>
        {/* A list load failure retries the load; a row action's outcome stays in
            its dialog, so only the closeable card shows anything here. */}
        {providers.listError && (
          <ModelFeedbackLine
            feedback={{ kind: "error", message: providers.listError, retry: () => providers.retryList() }}
            retryLabel={t("agent.providers.retry")}
            busy={providerBusy}
          />
        )}
        {!providers.editing && providers.feedback && (
          <ModelFeedbackLine feedback={providers.feedback} retryLabel={t("agent.providers.retry")} busy={providerBusy} />
        )}
      </section>

      {overlayHostRef.current
        ? createPortal(formDialogs, overlayHostRef.current)
        : formDialogs}
    </>
  );
}
