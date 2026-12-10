// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nProvider } from "./i18n";
import SettingsModal from "./SettingsModal";
import { defaultAppSettings } from "./types";

// React 19 requires the act() environment flag when not running through
// @testing-library/react, and jsdom lacks matchMedia.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const matchMedia = (query: string): MediaQueryList => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => undefined,
  removeListener: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => false,
} as unknown as MediaQueryList);
window.matchMedia = window.matchMedia ?? matchMedia;

describe("settings interactions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const renderSettings = (onSettingsChange: (next: unknown) => void) => {
    act(() => {
      root.render(
        <I18nProvider>
          <SettingsModal
            settings={{ ...defaultAppSettings, locale: "zh-CN" }}
            accounts={[]}
            demoMode
            onClose={() => undefined}
            onSettingsChange={onSettingsChange as never}
          />
        </I18nProvider>,
      );
    });
    return root;
  };

  it("clicking the English option publishes a locale change", () => {
    const onSettingsChange = vi.fn(() => undefined);
    renderSettings(onSettingsChange);

    const trigger = container.querySelector<HTMLButtonElement>("#interface-language");
    expect(trigger, "language combobox trigger should exist").not.toBeNull();
    expect(trigger!.textContent).toContain("简体中文");

    act(() => {
      trigger!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    const menu = document.querySelector('[role="listbox"]');
    expect(menu, "listbox should expand after clicking the trigger").not.toBeNull();

    const english = Array.from(document.querySelectorAll<HTMLSpanElement>('[role="option"]'))
      .find((option) => option.textContent === "English");
    expect(english, "English option should be present").not.toBeNull();

    act(() => {
      english!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });

    expect(onSettingsChange).toHaveBeenCalledTimes(1);
    expect(onSettingsChange).toHaveBeenCalledWith(expect.objectContaining({ locale: "en-US" }));
    const triggerAfter = container.querySelector<HTMLButtonElement>("#interface-language");
    expect(triggerAfter!.textContent).toContain("English");
  });

  it.each([
    ["CLI", "cli", "agentCliAccessLevel"],
    ["MCP", "mcp", "agentMcpAccessLevel"],
  ])("shows the %s full-access warning and changes only its setting after approval", async (entry, tab, field) => {
    const onSettingsChange = vi.fn();
    renderSettings(onSettingsChange);
    await act(async () => { container.querySelector<HTMLButtonElement>("#settings-nav-connections")!.click(); });
    if (tab === "cli") {
      act(() => { container.querySelectorAll<HTMLButtonElement>('.connections-tabs [role="tab"]')[1]!.click(); });
    }
    act(() => { container.querySelector<HTMLButtonElement>(`#agent-${tab}-access-level-conn`)!.click(); });
    const fullAccess = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent === "完全自动");
    expect(fullAccess).toBeDefined();
    act(() => { fullAccess!.click(); });
    expect(container.querySelector("#settings-confirmation-title")?.textContent).toBe(`为 ${entry} 启用「完全自动」？`);
    expect(container.querySelector("#settings-confirmation-description")?.textContent).toContain("发送邮件、移动邮件和删除草稿");
    expect(onSettingsChange).not.toHaveBeenCalled();
    const approve = [...container.querySelectorAll<HTMLButtonElement>('.confirmation-actions button')]
      .find((button) => button.textContent === "启用完全自动");
    await act(async () => { approve!.click(); });
    expect(onSettingsChange).toHaveBeenCalledWith(expect.objectContaining({
      agentCliAccessLevel: defaultAppSettings.agentCliAccessLevel,
      agentMcpAccessLevel: defaultAppSettings.agentMcpAccessLevel,
      [field]: "full-access",
    }));
  });
});
