import { CircleHelp, Minimize2, Monitor, Moon, Power, ShieldCheck, Sun } from "lucide-react";
import { useId } from "react";
import { useI18n } from "../i18n";
import CopyButton from "../CopyButton";
import type { AppTheme, CloseBehavior } from "../types";

/**
 * A short "where does my data go" note rendered as a badge next to a setting.
 * Kept visually distinct from regular hint text so privacy statements never
 * blend into ordinary descriptions.
 */
export function PrivacyNote({ note }: { note: string }) {
  return <span className="settings-privacy-note"><ShieldCheck size={12} aria-hidden="true" />{note}</span>;
}

export function ExternalGuideBlock(props: {
  id: string;
  label: string;
  hint: string;
  code: string;
  onCopy: (text: string, id: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="external-guide-block">
      <div className="external-guide-block-head">
        <span>
          <strong>{props.label}</strong>
          <small>{props.hint}</small>
        </span>
        <CopyButton
          className="secondary-button settings-copy-btn"
          text={props.code}
          ariaLabel={`${t("settings.agent.externalGuide.copy")} ${props.label}`}
          copiedAriaLabel={t("settings.agent.externalGuide.copied")}
          label={t("settings.agent.externalGuide.copy")}
          copiedLabel={t("settings.agent.externalGuide.copied")}
          onCopied={() => props.onCopy(props.code, props.id)}
          size={12}
        />
      </div>
      <pre className="external-guide-code"><code>{props.code}</code></pre>
    </div>
  );
}

export function SettingsFieldHelp({ text }: { text: string }) {
  return (
    <span className="field-help-icon" data-tooltip={text} aria-label={text} tabIndex={0} onMouseDown={(event) => event.preventDefault()}>
      <CircleHelp size={12} aria-hidden="true" />
    </span>
  );
}

export function Switch({
  id,
  checked,
  disabled = false,
  label,
  description,
  tooltip,
  privacyNote,
  onChange,
}: {
  id?: string;
  checked: boolean;
  disabled?: boolean;
  label: string;
  /** Optional: omit when the label is self-explanatory. */
  description?: string;
  /** Optional hover tooltip for extra context without static clutter. */
  tooltip?: string;
  /** Optional data-flow statement (e.g. what leaves the device when enabled). */
  privacyNote?: string;
  onChange: () => void;
}) {
  const descriptionId = useId();
  return (
    <div className="setting-row setting-switch-row" id={id}>
      <div>
        <strong className="setting-switch-label">
          {label}
          {tooltip && <SettingsFieldHelp text={tooltip} />}
        </strong>
        {description && <span id={descriptionId}>{description}</span>}
        {privacyNote && <PrivacyNote note={privacyNote} />}
      </div>
      <button
        className={`setting-switch${checked ? " active" : ""}`}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        aria-describedby={description ? descriptionId : undefined}
        disabled={disabled}
        onClick={onChange}
      >
        <span aria-hidden="true" />
      </button>
    </div>
  );
}

export function ThemeIcon({ value }: { value: AppTheme }) {
  if (value === "light") return <Sun size={17} />;
  if (value === "dark") return <Moon size={17} />;
  return <Monitor size={17} />;
}

export function NumberStepper({ value, min, max, onChange, disabled, decreaseLabel = "Decrease", increaseLabel = "Increase" }: {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  disabled?: boolean;
  decreaseLabel?: string;
  increaseLabel?: string;
}) {
  const clamp = (v: number) => Math.max(min, Math.min(max, v));
  return (
    <div className="number-stepper">
      <button type="button" onClick={() => onChange(clamp(value - 1))} disabled={disabled || value <= min} aria-label={decreaseLabel}>−</button>
      <input
        type="number"
        value={value}
        min={min}
        max={max}
        disabled={disabled}
        onChange={(e) => {
          const n = parseInt(e.target.value, 10);
          if (!Number.isNaN(n)) onChange(clamp(n));
        }}
      />
      <button type="button" onClick={() => onChange(clamp(value + 1))} disabled={disabled || value >= max} aria-label={increaseLabel}>+</button>
    </div>
  );
}

export function CloseBehaviorIcon({ value }: { value: CloseBehavior }) {
  if (value === "tray") return <Minimize2 size={17} />;
  if (value === "quit") return <Power size={17} />;
  return <CircleHelp size={17} />;
}
