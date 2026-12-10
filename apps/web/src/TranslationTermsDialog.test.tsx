// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "./i18n";
import TranslationTermsDialog from "./TranslationTermsDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("hands over focus and Escape as soon as the accepted terms start closing", async () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onAccept = vi.fn();
  const onDecline = vi.fn();
  try {
    await act(async () => root.render(
      <I18nProvider>
        <button id="settings-trigger" type="button">Settings</button>
        <TranslationTermsDialog open onAccept={onAccept} onDecline={onDecline} />
      </I18nProvider>,
    ));
    const accept = container.querySelector<HTMLButtonElement>("[data-dialog-initial-focus]")!;
    const settings = container.querySelector<HTMLButtonElement>("#settings-trigger")!;
    accept.focus();
    await act(async () => accept.click());
    expect(container.querySelector(".translation-terms-card.closing")).not.toBeNull();

    settings.focus();
    expect(document.activeElement).toBe(settings);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => settings.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(false);

    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(onAccept).toHaveBeenCalledOnce();
    expect(onDecline).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});
