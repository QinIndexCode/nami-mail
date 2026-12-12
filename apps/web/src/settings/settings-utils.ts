import type { KeyboardEvent } from "react";
import type { Translate } from "../i18n";
import { mailErrorMessage } from "../errorPresentation";
import type { AgentAccessLevel, AppSettingsPatch, AppTheme, BackgroundPreset, CloseBehavior, ListDensity, NotificationSound } from "../types";

/**
 * Confirmation kinds the settings modal can raise. Shared here so panel
 * components can request a confirmation without owning the dialog itself.
 */
export type PendingSettingsConfirmation =
  | "clear-background"
  | "restore-defaults"
  | "install-update"
  | "remove-translation-configuration"
  | "remove-translation-api-key"
  | "discard-translation-changes"
  | "discard-translation-changes-and-open-models"
  | "enable-full-access";

const confirmationCopyKeys = {
  "clear-background": ["settings.confirmation.clearBackgroundTitle", "settings.confirmation.clearBackgroundDescription", "settings.confirmation.clearBackgroundAction"],
  "restore-defaults": ["settings.confirmation.restoreDefaultsTitle", "settings.confirmation.restoreDefaultsDescription", "settings.confirmation.restoreDefaultsAction"],
  "install-update": ["settings.confirmation.installUpdateTitle", "settings.confirmation.installUpdateDescription", "settings.update.restartAndUpdate"],
  "remove-translation-configuration": ["settings.confirmation.removeTranslationServiceTitle", "settings.confirmation.removeTranslationServiceDescription", "settings.confirmation.removeTranslationServiceAction"],
  "remove-translation-api-key": ["settings.confirmation.removeTranslationApiKeyTitle", "settings.confirmation.removeTranslationApiKeyDescription", "settings.confirmation.removeTranslationApiKeyAction"],
  "discard-translation-changes": ["settings.confirmation.discardTranslationChangesTitle", "settings.confirmation.discardTranslationChangesDescription", "settings.confirmation.discardTranslationChangesAction"],
  "discard-translation-changes-and-open-models": ["settings.confirmation.discardTranslationChangesTitle", "settings.confirmation.discardTranslationChangesDescription", "settings.confirmation.discardTranslationChangesAndOpenModelsAction"],
  "enable-full-access": ["settings.agent.fullAccessWarningTitle", "settings.agent.fullAccessWarningDescription", "settings.agent.fullAccessWarningAction"],
} as const satisfies Record<PendingSettingsConfirmation, readonly [string, string, string]>;

export function settingsConfirmationCopy(t: Translate, kind: PendingSettingsConfirmation, accessPatch?: AppSettingsPatch) {
  const entry = accessPatch?.agentCliAccessLevel === "full-access"
    ? "CLI"
    : accessPatch?.agentMcpAccessLevel === "full-access" ? "MCP" : undefined;
  if (kind === "enable-full-access" && entry) {
    return {
      title: t("settings.connections.fullAccess.title", { entry }),
      description: t("settings.connections.fullAccess.description"),
      action: t("settings.connections.fullAccess.enable"),
    };
  }
  const [title, description, action] = confirmationCopyKeys[kind];
  return { title: t(title), description: t(description), action: t(action) };
}

/**
 * The themed select owns Escape while its listbox is expanded: an application
 * dialog listening for Escape must leave the event alone so the combobox closes
 * only its own menu instead of the dialog behind it.
 */
export function expandedThemedSelectOwnsEscape(
  eventTarget: Pick<Element, "closest"> | null,
  activeElement: Pick<Element, "closest"> | null,
): boolean {
  const selectControl = eventTarget?.closest(".select-control")
    ?? activeElement?.closest(".select-control");
  return Boolean(selectControl?.querySelector('[role="combobox"][aria-expanded="true"]'));
}

export function handleSettingsTabKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
  const { key, altKey, ctrlKey, metaKey } = event;
  if (altKey || ctrlKey || metaKey || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;

  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
  const current = tabs.findIndex((tab) => tab === event.target);
  if (current === -1) return;

  const direction = key === "ArrowLeft" ? -1 : 1;
  let index = (current + direction + tabs.length) % tabs.length;
  if (key === "Home") index = 0;
  if (key === "End") index = tabs.length - 1;
  const next = tabs[index];
  if (!next) return;
  event.preventDefault();
  next.focus();
  next.click();
}

export type BackgroundPresetOption = {
  id: Exclude<BackgroundPreset, "custom">;
  labelKey: string;
  descriptionKey: string;
  image?: string;
};

export const backgroundPresetOptions: readonly BackgroundPresetOption[] = [
  { id: "none", labelKey: "settings.backgroundPreset.none.label", descriptionKey: "settings.backgroundPreset.none.description" },
  { id: "paper", labelKey: "settings.backgroundPreset.paper.label", descriptionKey: "settings.backgroundPreset.paper.description", image: `${import.meta.env.BASE_URL}backgrounds/paper.png` },
  { id: "mist", labelKey: "settings.backgroundPreset.mist.label", descriptionKey: "settings.backgroundPreset.mist.description", image: `${import.meta.env.BASE_URL}backgrounds/mist.png` },
  { id: "coast", labelKey: "settings.backgroundPreset.coast.label", descriptionKey: "settings.backgroundPreset.coast.description", image: `${import.meta.env.BASE_URL}backgrounds/coast.png` },
  { id: "dawn", labelKey: "settings.backgroundPreset.dawn.label", descriptionKey: "settings.backgroundPreset.dawn.description", image: `${import.meta.env.BASE_URL}backgrounds/dawn.png` },
  { id: "night", labelKey: "settings.backgroundPreset.night.label", descriptionKey: "settings.backgroundPreset.night.description", image: `${import.meta.env.BASE_URL}backgrounds/night.png` },
];

export type TranslatedOption<T extends string> = { value: T; labelKey: string; detailKey: string };

export const themeOptions: Array<TranslatedOption<AppTheme>> = [
  { value: "system", labelKey: "settings.theme.system.label", detailKey: "settings.theme.system.detail" },
  { value: "light", labelKey: "settings.theme.light.label", detailKey: "settings.theme.light.detail" },
  { value: "dark", labelKey: "settings.theme.dark.label", detailKey: "settings.theme.dark.detail" },
];
export const listDensityOptions: Array<TranslatedOption<ListDensity>> = [
  { value: "comfortable", labelKey: "settings.density.comfortable.label", detailKey: "settings.density.comfortable.detail" },
  { value: "compact", labelKey: "settings.density.compact.label", detailKey: "settings.density.compact.detail" },
];
export const agentAccessLevelOptions: Array<TranslatedOption<AgentAccessLevel>> = [
  { value: "read-only", labelKey: "settings.agent.accessLevel.readOnly", detailKey: "settings.agent.accessLevel.readOnly.detail" },
  { value: "send-confirmed", labelKey: "settings.agent.accessLevel.sendConfirmed", detailKey: "settings.agent.accessLevel.sendConfirmed.detail" },
  { value: "full-access", labelKey: "settings.agent.accessLevel.fullAccess", detailKey: "settings.agent.accessLevel.fullAccess.detail" },
];

export const soundOptions: Array<TranslatedOption<NotificationSound>> = [
  { value: "system", labelKey: "settings.sound.system.label", detailKey: "settings.sound.system.detail" },
  { value: "soft", labelKey: "settings.sound.soft.label", detailKey: "settings.sound.soft.detail" },
  { value: "bright", labelKey: "settings.sound.bright.label", detailKey: "settings.sound.bright.detail" },
  { value: "chime", labelKey: "settings.sound.chime.label", detailKey: "settings.sound.chime.detail" },
  { value: "bubble", labelKey: "settings.sound.bubble.label", detailKey: "settings.sound.bubble.detail" },
  { value: "calm", labelKey: "settings.sound.calm.label", detailKey: "settings.sound.calm.detail" },
  { value: "ping", labelKey: "settings.sound.ping.label", detailKey: "settings.sound.ping.detail" },
  { value: "none", labelKey: "settings.sound.none.label", detailKey: "settings.sound.none.detail" },
];

export const closeBehaviorOptions: Array<TranslatedOption<CloseBehavior>> = [
  { value: "ask", labelKey: "settings.closeBehavior.ask.label", detailKey: "settings.closeBehavior.ask.detail" },
  { value: "tray", labelKey: "settings.closeBehavior.tray.label", detailKey: "settings.closeBehavior.tray.detail" },
  { value: "quit", labelKey: "settings.closeBehavior.quit.label", detailKey: "settings.closeBehavior.quit.detail" },
];

export const externalCliGuideCode = "namimail pair\nnamimail status";
export const externalMcpGuideCode = [
  "{",
  '  "mcpServers": {',
  '    "namimail": {',
  '      "command": "cmd.exe",',
  '      "args": ["/d", "/s", "/c", "namimail mcp start"]',
  "    }",
  "  }",
  "}",
].join("\n");
export const externalServiceGuideCode = "namimail service start\nnamimail service stop";
export const externalDocsUrl = "https://github.com/QinIndexCode/nami-mail";

export function errorMessage(error: unknown, fallback: string, t: Translate): string {
  return mailErrorMessage(error, fallback, t);
}

const backgroundContentTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

export function backgroundContentTypeForFile(file: File): string | undefined {
  if (backgroundContentTypes.has(file.type)) return file.type;
  const filename = file.name.toLowerCase();
  if (filename.endsWith(".jpg") || filename.endsWith(".jpeg")) return "image/jpeg";
  if (filename.endsWith(".png")) return "image/png";
  if (filename.endsWith(".webp")) return "image/webp";
  return undefined;
}

export function revokeDemoObjectUrl(url: string | null | undefined): void {
  if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
}

/**
 * Copies text to the clipboard with a short-lived fallback for
 * local sessions where clipboard permissions are unavailable.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the short-lived selection fallback below.
  }
  const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none;";
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    activeElement?.focus({ preventScroll: true });
  }
}

export const maxBackgroundUploadBytes = 50 * 1024 * 1024;
