import { useEffect, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, ListFilter, X } from "lucide-react";
import { attachmentKinds, type AttachmentKind } from "./attachmentPresentation";
import DatePicker from "./DatePicker";
import { isWithinDialogFocus } from "./hooks/useDialogFocus";
import { useFloatingPanel } from "./hooks/useFloatingPanel";
import { useI18n } from "./i18n";
import type { MessageListSortOrder } from "./mailListState";
import { IconButton } from "./mailUi";

const sortOrders = ["newest", "oldest", "sender", "importance"] as const satisfies readonly MessageListSortOrder[];

type MailListFilterProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  overlayHostRef: RefObject<HTMLElement | null>;
  sortOrder: MessageListSortOrder;
  onSortChange: (sort: MessageListSortOrder) => void;
  attachmentsOnly: boolean;
  onAttachmentsOnlyChange: (attachmentsOnly: boolean) => void;
  attachmentKind: AttachmentKind | undefined;
  onAttachmentKindChange: (kind: AttachmentKind | undefined) => void;
  dateFrom: string;
  onDateFromChange: (date: string) => void;
  dateTo: string;
  onDateToChange: (date: string) => void;
};

function FilterOption({ label, checked, onClick }: { label: string; checked: boolean; onClick: () => void }) {
  return (
    <button type="button" role="menuitemradio" aria-checked={checked} className={`list-filter-option${checked ? " active" : ""}`} onClick={onClick}>
      <span>{label}</span>
      {checked && <Check size={13} className="list-filter-option-check" />}
    </button>
  );
}

export default function MailListFilter({
  open, onOpenChange, triggerRef, overlayHostRef, sortOrder, onSortChange,
  attachmentsOnly, onAttachmentsOnlyChange, attachmentKind, onAttachmentKindChange,
  dateFrom, onDateFromChange, dateTo, onDateToChange,
}: MailListFilterProps) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement>(null);
  const menuLabel = t("mail.listFilter.menuLabel");
  const fromLabel = t("mail.filter.fromDate");
  const toLabel = t("mail.filter.toDate");
  const overlayHost = overlayHostRef.current;
  useFloatingPanel({ open, triggerRef, panelRef, placement: "bottom-end" });

  useEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    panel.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')?.focus({ preventScroll: true });
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (triggerRef.current?.contains(event.target as Node) || isWithinDialogFocus(panel, event.target)) return;
      onOpenChange(false);
    };
    window.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => window.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [onOpenChange, open, triggerRef]);

  return (
    <div className="list-filter-wrap">
      <button ref={triggerRef} type="button" className={`list-filter-toggle${open ? " active" : ""}`} onClick={() => onOpenChange(!open)}
        aria-expanded={open} aria-haspopup="menu" aria-label={menuLabel} data-tooltip={menuLabel}>
        <ListFilter size={16} />
      </button>
      {open && overlayHost && createPortal(
        <div ref={panelRef} className="list-filter-panel" role="menu" aria-label={menuLabel}>
          <div className="list-filter-group" role="group" aria-label={t("mail.sort.label")}>
            <span className="list-filter-heading">{t("mail.sort.label")}</span>
            {sortOrders.map((order) => (
              <FilterOption key={order} label={t(`mail.sort.${order}`)} checked={sortOrder === order} onClick={() => onSortChange(order)} />
            ))}
            {sortOrder === "importance" && <span className="list-filter-option-hint">{t("mail.sort.importanceHint")}</span>}
          </div>
          <div className="list-filter-divider" role="separator" />
          <div className="list-filter-group" role="group" aria-label={t("mail.filter.label")}>
            <span className="list-filter-heading">{t("mail.filter.label")}</span>
            <FilterOption label={t("mail.filter.all")} checked={!attachmentsOnly} onClick={() => onAttachmentsOnlyChange(false)} />
            <FilterOption label={t("mail.filter.attachments")} checked={attachmentsOnly} onClick={() => onAttachmentsOnlyChange(true)} />
          </div>
          <div className="list-filter-divider" role="separator" />
          <div className="list-filter-group" role="group" aria-label={t("mail.filter.attachmentKind")}>
            <span className="list-filter-heading">{t("mail.filter.attachmentKind")}</span>
            <div className="kind-chip-row" role="radiogroup" aria-label={t("mail.filter.attachmentKind")}>
              <button type="button" role="radio" aria-checked={attachmentKind === undefined} className={`kind-chip${attachmentKind === undefined ? " active" : ""}`} onClick={() => onAttachmentKindChange(undefined)}>{t("mail.filter.anyKind")}</button>
              {attachmentKinds.map((kind) => (
                <button key={kind} type="button" role="radio" aria-checked={attachmentKind === kind} className={`kind-chip${attachmentKind === kind ? " active" : ""}`} onClick={() => onAttachmentKindChange(attachmentKind === kind ? undefined : kind)}>{t(`attachment.${kind}`)}</button>
              ))}
            </div>
          </div>
          <div className="list-filter-divider" role="separator" />
          <div className="list-filter-group" role="group" aria-label={t("mail.filter.dateRange")}>
            <span className="list-filter-heading">{t("mail.filter.dateRange")}</span>
            <div className="date-range-row">
              <DatePicker mode="date" value={dateFrom} onChange={onDateFromChange} className="date-range-picker" placeholder={fromLabel} aria-label={fromLabel} maxDate={dateTo || undefined} panelHost={panelRef} />
              <DatePicker mode="date" value={dateTo} onChange={onDateToChange} className="date-range-picker" placeholder={toLabel} aria-label={toLabel} minDate={dateFrom || undefined} panelHost={panelRef} />
              {(dateFrom || dateTo) && <IconButton label={t("mail.filter.clearDates")} className="date-range-clear" onClick={() => { onDateFromChange(""); onDateToChange(""); }}><X size={13} /></IconButton>}
            </div>
          </div>
        </div>,
        overlayHost,
      )}
    </div>
  );
}
