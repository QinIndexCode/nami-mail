import { useEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, ListFilter, X } from "lucide-react";
import { attachmentKinds } from "./attachmentPresentation";
import type { MailListFilters } from "./app/mailListFilters";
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
  filters: MailListFilters;
  onChange: (filters: MailListFilters) => void;
  summary: string;
};

/** Menu arrows move focus; radio arrows also commit a choice. Date pickers own their keys. */
function navigateOptions(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
  const target = event.target;
  if (!(target instanceof HTMLButtonElement)) return;
  const role = target.getAttribute("role");
  if (role !== "radio" && role !== "menuitemradio") return;
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(`[role="${role}"]`));
  const index = options.indexOf(target);
  if (index < 0) return;
  let next: number;
  switch (event.key) {
    case "ArrowLeft":
    case "ArrowUp": next = (index + options.length - 1) % options.length; break;
    case "ArrowRight":
    case "ArrowDown": next = (index + 1) % options.length; break;
    case "Home": next = 0; break;
    case "End": next = options.length - 1; break;
    default: return;
  }
  event.preventDefault();
  event.stopPropagation();
  const choice = options[next]!;
  choice.focus();
  if (role === "radio" && choice.getAttribute("aria-checked") !== "true") choice.click();
}

export function MailSearchScope({ value, onChange }: { value: "view" | "all"; onChange: (scope: "view" | "all") => void }) {
  const { t } = useI18n();
  return (
    <span className="search-scope-switch" role="radiogroup" aria-label={t("mail.search.scopeLabel")} onKeyDown={navigateOptions}>
      <button type="button" role="radio" tabIndex={value === "view" ? 0 : -1} aria-checked={value === "view"} onClick={() => onChange("view")}>{t("mail.search.scopeCurrent")}</button>
      <button type="button" role="radio" tabIndex={value === "all" ? 0 : -1} aria-checked={value === "all"} onClick={() => onChange("all")}>{t("mail.search.scopeAll")}</button>
    </span>
  );
}

export function ActiveMailFilter({ summary, onClear }: { summary: string; onClear: () => void }) {
  const { t } = useI18n();
  const label = t("mail.filter.clearSummary", { summary });
  return (
    <button type="button" className="active-mail-filter" aria-label={label} data-tooltip={label} onClick={onClear}>
      <ListFilter size={14} aria-hidden="true" /><span>{summary}</span><X size={14} aria-hidden="true" />
    </button>
  );
}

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
  filters, onChange, summary,
}: MailListFilterProps) {
  const { t } = useI18n();
  const { attachmentsOnly, attachmentKind, dateFrom, dateTo } = filters;
  const withAttachments = attachmentsOnly || Boolean(attachmentKind);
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
    const closeOutside = (event: Event) => {
      if (triggerRef.current?.contains(event.target as Node) || isWithinDialogFocus(panel, event.target)) return;
      onOpenChange(false);
    };
    window.addEventListener("pointerdown", closeOutside);
    window.addEventListener("focusin", closeOutside);
    return () => {
      window.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("focusin", closeOutside);
    };
  }, [onOpenChange, open, triggerRef]);

  return (
    <div className="list-filter-wrap">
      <button ref={triggerRef} type="button" className={`icon-button list-filter-toggle${open ? " active" : ""}${summary ? " filtered" : ""}`} onClick={() => onOpenChange(!open)}
        aria-expanded={open} aria-haspopup="menu" aria-label={menuLabel} aria-description={summary || undefined} data-tooltip={menuLabel}>
        <ListFilter size={16} />
      </button>
      {open && overlayHost && createPortal(
        <div ref={panelRef} className="list-filter-panel" role="menu" aria-label={menuLabel} onKeyDown={navigateOptions}>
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
            <FilterOption label={t("mail.filter.all")} checked={!withAttachments} onClick={() => onChange({ ...filters, attachmentsOnly: false, attachmentKind: undefined })} />
            <FilterOption label={t("mail.filter.attachments")} checked={withAttachments} onClick={() => onChange({ ...filters, attachmentsOnly: true })} />
          </div>
          <div className="list-filter-divider" role="separator" />
          <div className="list-filter-group" role="group" aria-label={t("mail.filter.attachmentKind")}>
            <span className="list-filter-heading">{t("mail.filter.attachmentKind")}</span>
            <div className="kind-chip-row" role="radiogroup" aria-label={t("mail.filter.attachmentKind")}>
              <button type="button" role="radio" tabIndex={attachmentKind ? -1 : 0} aria-checked={!attachmentKind} className={`kind-chip${!attachmentKind ? " active" : ""}`} onClick={() => onChange({ ...filters, attachmentKind: undefined })}>{t("mail.filter.anyKind")}</button>
              {attachmentKinds.map((kind) => (
                <button key={kind} type="button" role="radio" tabIndex={attachmentKind === kind ? 0 : -1} aria-checked={attachmentKind === kind} className={`kind-chip${attachmentKind === kind ? " active" : ""}`} onClick={() => onChange({ ...filters, attachmentsOnly: true, attachmentKind: kind })}>{t(`attachment.${kind}`)}</button>
              ))}
            </div>
          </div>
          <div className="list-filter-divider" role="separator" />
          <div className="list-filter-group" role="group" aria-label={t("mail.filter.dateRange")}>
            <span className="list-filter-heading">{t("mail.filter.dateRange")}</span>
            <div className="date-range-row">
              <DatePicker mode="date" value={dateFrom} onChange={(value) => onChange({ ...filters, dateFrom: value })} className="date-range-picker" placeholder={fromLabel} aria-label={fromLabel} maxDate={dateTo || undefined} panelHost={panelRef} />
              <DatePicker mode="date" value={dateTo} onChange={(value) => onChange({ ...filters, dateTo: value })} className="date-range-picker" placeholder={toLabel} aria-label={toLabel} minDate={dateFrom || undefined} panelHost={panelRef} />
              {(dateFrom || dateTo) && <IconButton label={t("mail.filter.clearDates")} className="date-range-clear" onClick={() => {
                onChange({ ...filters, dateFrom: "", dateTo: "" });
                panelRef.current?.querySelector<HTMLButtonElement>(".date-range-picker button")?.focus();
              }}><X size={13} /></IconButton>}
            </div>
          </div>
        </div>,
        overlayHost,
      )}
    </div>
  );
}
