import type { VerificationMailNotice } from "@nami/agent-contracts";
import { KeyRound, X } from "lucide-react";
import { useId, useState } from "react";
import { autoReplySenderLabel } from "./AutoReplyPendingDialog";
import { MAIL_TOAST_EXIT_DURATION_MS } from "./AutoReplyToastStack";
import CopyButton from "./CopyButton";
import { localizeMessageLinks } from "./app/app-utils";
import { copyVerificationCodeToClipboard } from "./app/verificationClipboard";
import { useDismissTransition } from "./hooks/useDismissTransition";
import { useI18n } from "./i18n";

type Props = {
  notice: VerificationMailNotice;
  onDismiss: () => void;
  onOpen: (notice: VerificationMailNotice) => Promise<void>;
};

export function VerificationMailToast({ notice, onDismiss, onOpen }: Props) {
  const { locale, t } = useI18n();
  const id = useId();
  const { closing, requestClose } = useDismissTransition(onDismiss, MAIL_TOAST_EXIT_DURATION_MS);
  const [copyState, setCopyState] = useState<"ready" | "copying" | "failed">("ready");
  const { code, fromName, fromAddress, junk, source } = notice;
  const subject = localizeMessageLinks(notice.subject, locale).trim() || t("mail.message.noSubject");
  const excerpt = localizeMessageLinks(notice.excerpt, locale);
  const sender = fromAddress || fromName || t("mail.notification.newContact");
  const senderLabel = fromAddress && fromName ? autoReplySenderLabel(fromName, fromAddress) : sender;
  const showExcerpt = Boolean(excerpt && excerpt !== subject);
  const copyLabel = t("mail.verification.notice.copy", { code });
  const copiedLabel = t("mail.verification.notice.copied");
  const copy = async (text: string) => {
    if (notice.expiresAt <= Date.now()) {
      requestClose();
      return false;
    }
    setCopyState("copying");
    const copied = await copyVerificationCodeToClipboard(text);
    setCopyState(copied ? "ready" : "failed");
    return copied;
  };
  return (
    <article className={`auto-reply-toast verification-mail-toast${closing ? " closing" : ""}`} aria-labelledby={`${id}-title`}>
      <header className="auto-reply-toast-heading">
        <span className="auto-reply-toast-icon" aria-hidden="true"><KeyRound size={17} /></span>
        <div className="auto-reply-toast-heading-text">
          <h3 id={`${id}-title`}>{t(code ? "mail.verification.notice.title" : "mail.verification.notice.suspected")}</h3>
        </div>
        {junk && <span className="auto-reply-sensitive-badge auto-reply-toast-sensitive">{t("mail.verification.notice.junk")}</span>}
        <button className="auto-reply-toast-dismiss" type="button" aria-label={t("common.closeNotification")} onClick={requestClose}><X size={15} /></button>
      </header>
      <p className="auto-reply-toast-subject" id={`${id}-subject`}><bdi>{subject}</bdi></p>
      <p className="auto-reply-toast-sender verification-mail-sender" id={`${id}-sender`} data-tooltip={senderLabel}><bdi>{sender}</bdi></p>
      {showExcerpt && (
        <p className="auto-reply-toast-reply" id={`${id}-excerpt`}>
          {t("mail.verification.notice.excerpt", { source: t(`mail.verification.${source}`) })} · <bdi>{excerpt}</bdi>
        </p>
      )}
      {copyState === "failed" && <p className="auto-reply-toast-error" role="alert">{t("mail.verification.copyFailed")}</p>}
      <footer className="auto-reply-toast-footer">
        <button className="secondary-button" type="button" onClick={() => { void onOpen(notice); requestClose(); }}>
          {t("mail.verification.notice.open")}
        </button>
        {code && (
          <CopyButton
            className="toast-action"
            text={code}
            label={copyLabel}
            ariaLabel={copyLabel}
            copiedLabel={copiedLabel}
            copiedAriaLabel={copiedLabel}
            ariaDescribedBy={`${id}-subject ${id}-sender${showExcerpt ? ` ${id}-excerpt` : ""}`}
            disabled={copyState === "copying"}
            size={13}
            copy={copy}
          />
        )}
      </footer>
    </article>
  );
}
