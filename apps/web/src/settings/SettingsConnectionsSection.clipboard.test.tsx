// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsConnectionsSection from "./SettingsConnectionsSection";
import { I18nProvider, translate } from "../i18n";
import { defaultAppSettings, type AppSettings } from "../types";
import type * as ApiModule from "../api";
import type { ExternalPairingSummary } from "../agentTypes";

const mockSettings: AppSettings = {
  ...defaultAppSettings,
};

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      agentPairings: vi.fn(async () => ({ pairings: [] as ExternalPairingSummary[] })),
    },
  };
});

describe("settings connections copy buttons", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const t = (k: string, p?: Parameters<typeof translate>[2]) => translate("zh-CN", k, p);

  async function renderSection(demoMode = true, tabRequest?: React.ComponentProps<typeof SettingsConnectionsSection>["tabRequest"]) {
    await act(async () => {
      root.render(
        <I18nProvider>
          <SettingsConnectionsSection
            t={t}
            tabRequest={tabRequest}
            formatDate={(v) => v}
            overlayHostRef={{ current: null }}
            currentSettings={mockSettings}
            controlsBusy={false}
            demoMode={demoMode}
            accounts={[]}
            applyOptimisticSettings={() => Promise.resolve()}
            requestAccessLevelChange={() => undefined}
          />
        </I18nProvider>,
      );
    });
  }

  it("reveals a requested panel and lets a later search select the same tab again", async () => {
    const firstRequest = { tab: "cli" } as const;
    await renderSection(true, firstRequest);

    const cliPanel = container.querySelector("#connections-cli-panel");
    expect(cliPanel?.getAttribute("aria-labelledby")).toBe("connections-cli-tab");
    expect(cliPanel?.querySelector("#agent-cli-access-level-conn")).not.toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>("#connections-mcp-tab")?.click());
    await renderSection(true, firstRequest);
    expect(container.querySelector("#connections-mcp-panel #agent-mcp-access-level-conn")).not.toBeNull();

    await renderSection(true, { tab: "cli" });
    expect(container.querySelector("#connections-cli-tab")?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector("#connections-cli-panel")).not.toBeNull();

    await renderSection(true, { tab: "pairings" });
    expect(container.querySelector("#connections-pairings-panel")?.getAttribute("aria-labelledby")).toBe("connections-pairings-tab");
  });

  it("copies namimail pair command with transition, checkmark, and 1500ms reset", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await renderSection();

    const pairBtn = container.querySelector<HTMLButtonElement>(".connections-step-pill .connections-inline-copy");
    expect(pairBtn).not.toBeNull();
    expect(pairBtn?.classList.contains("settings-copy-btn")).toBe(true);
    expect(pairBtn?.classList.contains("copied")).toBe(false);
    expect(pairBtn?.querySelector(".lucide-copy")).not.toBeNull();

    await act(async () => {
      pairBtn?.click();
    });

    expect(writeText).toHaveBeenCalledWith("namimail pair");
    expect(pairBtn?.classList.contains("copied")).toBe(true);
    expect(pairBtn?.querySelector(".lucide-check")).not.toBeNull();
    expect(pairBtn?.parentElement?.querySelector('[role="status"]')?.textContent).toBe(t("settings.connections.mcp.copiedCommand"));

    // Advance 1400ms: still copied
    act(() => {
      vi.advanceTimersByTime(1400);
    });
    expect(pairBtn?.classList.contains("copied")).toBe(true);
    expect(pairBtn?.querySelector(".lucide-check")).not.toBeNull();

    // Advance another 200ms (total 1600ms >= 1500ms): reverts back to copy
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(pairBtn?.classList.contains("copied")).toBe(false);
    expect(pairBtn?.querySelector(".lucide-copy")).not.toBeNull();
    vi.useRealTimers();
  });

  it.each([
    [false, "settings.connections.mcp.checkConnectionOnHost"],
    [true, "settings.connections.mcp.checkConnection"],
  ])("offers a terminal status check with the correct host context (desktop=%s)", async (desktop, labelKey) => {
    if (desktop) vi.stubGlobal("namiDesktop", {});
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await renderSection(false);

    const guide = container.querySelector(".connections-guide-banner");
    expect(guide?.querySelector(".connections-guide-check-label")?.textContent).toBe(t(labelKey));
    expect(guide?.querySelector(".status-dot")).toBeNull();
    const button = guide?.querySelector<HTMLButtonElement>(".connections-guide-check button");
    expect(button?.getAttribute("aria-label")).toBe(t("settings.connections.mcp.copyStatusCommand"));
    await act(async () => button?.click());
    expect(writeText).toHaveBeenCalledWith("namimail status");
  });

  it("copies IDE path and json configuration with transition and checkmark", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await renderSection();

    const buttons = container.querySelectorAll<HTMLButtonElement>(".connections-code-actions button.settings-copy-btn");
    expect(buttons.length).toBeGreaterThanOrEqual(2);

    const pathBtn = buttons[0];
    await act(async () => {
      pathBtn.click();
    });

    expect(pathBtn.classList.contains("copied")).toBe(true);
    expect(pathBtn.querySelector(".lucide-check")).not.toBeNull();
    expect(pathBtn.textContent).toContain(translate("zh-CN", "settings.connections.mcp.copiedPath"));

    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(pathBtn.classList.contains("copied")).toBe(false);
    expect(pathBtn.querySelector(".lucide-copy")).not.toBeNull();
    expect(pathBtn.textContent).toContain(translate("zh-CN", "settings.connections.mcp.copyPath"));
    vi.useRealTimers();
  });

  it("shows the step-1 done chip only while a pairing is active, in the pill's own styling", async () => {
    // Demo mode has no pairings, so the default render must not show a chip…
    await renderSection();
    expect(container.querySelector(".connections-step-done")).toBeNull();

    // …while an active pairing marks guide step 1 complete. The chip must be
    // the pill-context class (the pairing-list status chip has no colour
    // outside an `.external-pairing-*` row), carry the check icon, and leave
    // the copy button in place beside the command.
    const { api } = await import("../api");
    const agentPairings = vi.mocked(api.agentPairings);
    agentPairings.mockResolvedValue({
      pairings: [{
        clientId: "client-demo-0001",
        createdAt: "2026-10-24T00:00:00.000Z",
        expiresAt: "2027-01-22T00:00:00.000Z",
        accountIds: ["acc-1"],
        status: "active",
      }],
    });
    await renderSection(false);

    const pill = container.querySelector(".connections-step-pill");
    expect(pill).not.toBeNull();
    const chip = pill?.querySelector<HTMLElement>(".connections-step-done");
    expect(chip).not.toBeNull();
    expect(chip?.classList.contains("external-pairing-status")).toBe(false);
    expect(chip?.querySelector(".lucide-check")).not.toBeNull();
    expect(chip?.textContent).toBe(translate("zh-CN", "settings.connections.mcp.step1Done"));
    expect(pill?.querySelector(".connections-step-title")?.textContent).toBe(translate("zh-CN", "settings.connections.mcp.step1Title"));
    expect(pill?.querySelector<HTMLButtonElement>(".connections-inline-copy")).not.toBeNull();
    expect(pill?.textContent).toContain("namimail pair");
  });

  it("refreshes the visible authorized-client list and count after pairing", async () => {
    let publishChange: () => void = () => undefined;
    const unsubscribe = vi.fn();
    vi.stubGlobal("namiDesktop", {
      onExternalPairingsChanged: (listener: () => void) => {
        publishChange = listener;
        return unsubscribe;
      },
    });
    const { api } = await import("../api");
    const agentPairings = vi.mocked(api.agentPairings);
    let resolveInitial!: (value: Awaited<ReturnType<typeof api.agentPairings>>) => void;
    agentPairings.mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve; }));
    agentPairings.mockResolvedValueOnce({
      pairings: [{ clientId: "new-client", createdAt: "2026-12-07T00:00:00.000Z", accountIds: [], status: "active" }],
    });
    await renderSection(false);
    await act(async () => { container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[2]?.click(); });
    expect(container.querySelector(".external-pairing-row")).toBeNull();

    await act(async () => publishChange());
    expect(container.querySelector(".external-pairing-row")?.textContent).toContain("new-client");
    expect(container.querySelector(".connections-tab-count")?.textContent).toBe("1");
    await act(async () => resolveInitial({ pairings: [] }));
    expect(container.querySelector(".external-pairing-row")?.textContent).toContain("new-client");
    expect(unsubscribe).not.toHaveBeenCalled();
  });
});
