import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { CircleHelp } from "lucide-react";
import type { ExternalPairingPrompt } from "@nami/agent-contracts";
import { desktopBridge, type DesktopAgentConfirmationResult } from "../desktop";
import type { Translate } from "../i18n";
import type { Account } from "../types";
import { agentAccessLevelOptions } from "./settings-utils";

type Props = {
  accounts: Account[];
  t: Translate;
  showToast: (message: string, kind: "success" | "error") => void;
};

export function ExternalPairingDialog({ accounts, t, showToast }: Props) {
  const [prompt, setPrompt] = useState<ExternalPairingPrompt | null>(null);
  const [failureId, setFailureId] = useState<string>();
  const lastPrompt = useRef<ExternalPairingPrompt>(null);
  const onResult = useEffectEvent(({ confirmationId, ok, decision }: DesktopAgentConfirmationResult, stillOpen: boolean) => {
    if (confirmationId !== lastPrompt.current?.confirmationId) return;
    if (!ok) {
      if (stillOpen) setFailureId(confirmationId);
      else showToast(t("settings.connections.approval.failed"), "error");
    } else if (decision === "approve") {
      showToast(t(lastPrompt.current.operation === "pair"
        ? "settings.connections.approval.paired"
        : "settings.connections.pairings.revokeSuccess"), "success");
    }
  });

  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge?.onExternalPairingPrompt || !bridge.getExternalPairingPrompt) return;
    let subscribed = true;
    let receivedUpdate = false;
    let active: ExternalPairingPrompt | null = null;
    const updatePrompt = (value: ExternalPairingPrompt | null) => {
      active = value;
      if (value) lastPrompt.current = value;
      setFailureId(undefined);
      setPrompt(value);
    };
    const unsubscribe = bridge.onExternalPairingPrompt((value) => {
      receivedUpdate = true;
      updatePrompt(value);
    });
    const unsubscribeResult = bridge.onAgentConfirmationResult?.((result) => onResult(result, active !== null));
    void bridge.getExternalPairingPrompt().then((value) => {
      if (subscribed && !receivedUpdate && value !== undefined) updatePrompt(value);
    }).catch(() => undefined);
    return () => {
      subscribed = false;
      unsubscribe();
      unsubscribeResult?.();
    };
  }, []);

  if (!prompt) return null;
  return <PairingReview key={prompt.confirmationId} prompt={prompt} failed={failureId === prompt.confirmationId} accounts={accounts} t={t} />;
}

function PairingReview({ prompt, accounts, failed, t }: Omit<Props, "showToast"> & {
  prompt: ExternalPairingPrompt;
  failed: boolean;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const busy = submitting && !failed;
  const revoking = prompt.operation === "revoke";
  const noAccounts = !revoking && prompt.accountIds.length === 0;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    cancelRef.current?.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="confirmation-card external-pairing-dialog"
      role="alertdialog"
      aria-labelledby="external-pairing-title"
      aria-describedby={noAccounts ? "external-pairing-description" : undefined}
      data-nami-external-pairing-dialog
      data-nami-agent-confirmation-card
      data-nami-agent-confirmation-id={prompt.confirmationId}
      onCancel={(event) => event.preventDefault()}
    >
      <h3 id="external-pairing-title">
        {t(revoking ? "settings.connections.approval.revokeTitle" : "settings.connections.approval.title")}
        {revoking && <PairingHelp text={t("settings.connections.approval.revokeDescription")} />}
      </h3>
      {noAccounts ? (
        <p id="external-pairing-description">{t("settings.connections.approval.noAccounts")}</p>
      ) : (
        <dl className="external-pairing-details">
          <div className="setting-row">
            <dt>{t("settings.connections.approval.profile")}</dt>
            <dd>{prompt.profile}</dd>
          </div>
          <div className="setting-row">
            <dt>{t("settings.connections.approval.fingerprint")}</dt>
            <dd><code>{prompt.fingerprint}</code></dd>
          </div>
          {!revoking && (
            <>
              {(["cli", "mcp"] as const).map((client) => {
                const level = prompt.accessLevels[client];
                const option = agentAccessLevelOptions.find((entry) => entry.value === level);
                return (
                  <div className="setting-row" key={client}>
                    <dt>
                      {t(`settings.connections.${client}.accessLevelTitle`)}
                      <PairingHelp text={t(`settings.connections.approval.level.${level}`)} />
                    </dt>
                    <dd><strong>{t(option?.labelKey ?? level)}</strong></dd>
                  </div>
                );
              })}
              <div className="setting-row">
                <dt>{t("settings.connections.approval.accounts")}</dt>
                <dd>
                  <ul>
                    {prompt.accountIds.map((id, index) => (
                      <li key={id}>{accounts.find((account) => account.id === id)?.email
                        ?? t("settings.connections.approval.account", { number: index + 1 })}</li>
                    ))}
                  </ul>
                </dd>
              </div>
            </>
          )}
        </dl>
      )}
      {prompt.reviewUpdated && <p className="external-pairing-feedback" role="status">{t("settings.connections.approval.reviewUpdated")}</p>}
      {failed && <p className="external-pairing-feedback" role="alert">{t("settings.connections.approval.failed")}</p>}
      <div className="confirmation-actions">
        <button
          ref={cancelRef}
          type="button"
          className="secondary-button"
          aria-disabled={busy}
          data-nami-agent-confirmation-id={prompt.confirmationId}
          data-nami-agent-confirmation-decision="reject"
          onClick={(event) => { if (event.nativeEvent.isTrusted) setSubmitting(true); }}
        >
          {t(noAccounts ? "common.close" : "common.cancel")}
        </button>
        {!noAccounts && (
          <button
            type="button"
            className={revoking ? "danger-button" : "primary-button"}
            aria-disabled={busy}
            data-nami-agent-confirmation-id={prompt.confirmationId}
            data-nami-agent-confirmation-decision="approve"
            onClick={(event) => { if (event.nativeEvent.isTrusted) setSubmitting(true); }}
          >
            {t(busy ? "common.loading" : revoking ? "settings.connections.pairings.revoke" : "settings.connections.approval.allow")}
          </button>
        )}
      </div>
    </dialog>
  );
}

function PairingHelp({ text }: { text: string }) {
  return (
    <span className="field-help-icon" data-tooltip={text} aria-label={text} tabIndex={0}>
      <CircleHelp size={12} aria-hidden="true" />
    </span>
  );
}
