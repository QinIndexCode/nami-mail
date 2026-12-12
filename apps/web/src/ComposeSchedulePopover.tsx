import { CalendarClock, X } from "lucide-react";
import DatePicker from "./DatePicker";
import type { PanelHost } from "./hooks/useFloatingPanel";
import { useI18n } from "./i18n";
import { datetimeLocalFromDate } from "./mailUi";

const scheduleOptions = [
  { key: "inOneHour", compute: () => new Date(Date.now() + 60 * 60_000) },
  { key: "tonight", compute: () => {
    const date = new Date();
    date.setHours(23, 0, 0, 0);
    if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1);
    return date;
  } },
  { key: "tomorrowMorning", compute: () => {
    const date = new Date();
    date.setDate(date.getDate() + 1);
    date.setHours(9, 0, 0, 0);
    return date;
  } },
  { key: "nextMondayMorning", compute: () => {
    const date = new Date();
    const daysUntilMonday = date.getDay() === 0 ? 1 : 8 - date.getDay();
    date.setDate(date.getDate() + daysUntilMonday);
    date.setHours(9, 0, 0, 0);
    return date;
  } },
] as const;

type ComposeSchedulePopoverProps = {
  value: string;
  disabled: boolean;
  panelHost: PanelHost;
  onSelect: (value: string) => void;
  onClear: () => void;
};

export default function ComposeSchedulePopover({ value, disabled, panelHost, onSelect, onClear }: ComposeSchedulePopoverProps) {
  const { t } = useI18n();
  return (
    <div className="compose-schedule-popover" role="dialog" aria-label={t("compose.schedule")}>
      <div className="compose-schedule-field">
        <CalendarClock size={15} className="compose-schedule-icon" aria-hidden="true" />
        <DatePicker mode="datetime" value={value} onChange={onSelect} disabled={disabled} aria-label={t("compose.schedule")} panelHost={panelHost} />
        {value && <button className="compose-schedule-clear" type="button" onClick={onClear} disabled={disabled} aria-label={t("compose.schedule.clear")}><X size={15} /></button>}
      </div>
      <div className="compose-schedule-quick" role="group" aria-label={t("compose.schedule.quickLabel")}>
        {scheduleOptions.map((option) => (
          <button key={option.key} type="button"
            className={`schedule-chip${value === datetimeLocalFromDate(option.compute()) ? " active" : ""}`}
            onClick={() => onSelect(datetimeLocalFromDate(option.compute()))} disabled={disabled}>
            {t(`compose.schedule.${option.key}`)}
          </button>
        ))}
      </div>
    </div>
  );
}
