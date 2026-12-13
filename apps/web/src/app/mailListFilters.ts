import type { AttachmentKind } from "../attachmentPresentation";
import type { Translate } from "../i18n";
import type { MessageListQuery } from "../mailListState";

export type MailListFilters = {
  attachmentsOnly: boolean;
  attachmentKind?: AttachmentKind;
  dateFrom: string;
  dateTo: string;
};

export const emptyMailFilters: MailListFilters = { attachmentsOnly: false, dateFrom: "", dateTo: "" };

/** The visible end date is inclusive. Advance by a local day, including on DST boundaries. */
export function mailFilterQuery({ attachmentsOnly, attachmentKind, dateFrom, dateTo }: MailListFilters):
  Pick<MessageListQuery, "attachmentsOnly" | "attachmentKind" | "after" | "before"> {
  const end = dateTo ? new Date(`${dateTo}T00:00:00`) : undefined;
  if (end) end.setDate(end.getDate() + 1);
  return {
    attachmentsOnly,
    attachmentKind,
    after: dateFrom ? new Date(`${dateFrom}T00:00:00`).toISOString() : undefined,
    before: end?.toISOString(),
  };
}

export function mailFilterSummary({ attachmentsOnly, attachmentKind, dateFrom, dateTo }: MailListFilters, t: Translate): string {
  const attachment = attachmentKind ? t(`attachment.${attachmentKind}`) : attachmentsOnly ? t("mail.filter.attachments") : "";
  const dates = dateFrom && dateTo
    ? dateFrom === dateTo ? dateFrom : `${dateFrom} – ${dateTo}`
    : dateFrom ? t("mail.filter.since", { date: dateFrom })
    : dateTo ? t("mail.filter.through", { date: dateTo }) : "";
  return [attachment, dates].filter(Boolean).join(" · ");
}
