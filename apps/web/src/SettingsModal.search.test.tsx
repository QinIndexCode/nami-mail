// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nProvider } from "./i18n";
import SettingsModal from "./SettingsModal";
import { defaultAppSettings } from "./types";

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

describe("SettingsModal sidebar search", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (request: string) => {
        const body = request.endsWith("/api/translation/configuration")
          ? { ok: true, enabled: false, endpoint: "", apiKeyConfigured: false, source: "none", timeoutMs: 25_000, primary: "google", backup: "mymemory", providers: [] }
          : { items: [], defaultProviderId: null, pairings: [], quarantined: [] };
        return Response.json(body);
      }),
    );
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    container.remove();
    vi.unstubAllGlobals();
  });

  const renderModal = (props: Partial<React.ComponentProps<typeof SettingsModal>> = {}) => {
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider>
          <SettingsModal
            settings={defaultAppSettings}
            accounts={[]}
            demoMode
            categoryRequest={{ category: "language", nonce: 1 }}
            onClose={() => undefined}
            onSettingsChange={() => undefined}
            {...props}
          />
        </I18nProvider>,
      );
    });
  };

  const searchInput = () => container.querySelector<HTMLInputElement>(".settings-nav-search-input")!;
  const typeQuery = (value: string) => act(async () => {
    const input = searchInput();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const press = (key: string, options: KeyboardEventInit = {}) => act(async () => {
    searchInput().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
  });
  const pressResult = (id: string) => act(async () => {
    container.querySelector<HTMLButtonElement>(`[data-settings-search-result="${id}"]`)!.click();
  });
  const nextFrame = () => act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

  it("renders the sidebar search input with localized placeholder", () => {
    renderModal();

    expect(searchInput().placeholder).toBe("搜索设置...");
    expect(searchInput().getAttribute("aria-autocomplete")).toBe("list");
    expect(container.querySelector(".settings-nav-search-icon")).not.toBeNull();
  });

  it("updates results while typing without changing the current panel", async () => {
    renderModal();

    expect(container.querySelectorAll(".settings-nav-item").length).toBe(11);

    await typeQuery("暗色");

    expect(container.querySelector('[data-settings-nav="language"]')).not.toBeNull();
    expect(container.querySelector('[data-settings-nav="appearance"]')).toBeNull();
    const results = container.querySelectorAll(".settings-search-result-group");
    expect(results.length).toBe(1);
    expect(results[0].textContent).toContain("外观");
    expect(results[0].textContent).toContain("主题");

    const clearBtn = container.querySelector<HTMLButtonElement>(".settings-nav-search-clear");
    await act(async () => clearBtn!.click());
    expect(container.querySelectorAll(".settings-nav-item").length).toBe(11);
    expect(searchInput().value).toBe("");
  });

  it("shows empty state when no settings match the query", async () => {
    renderModal();

    await typeQuery("xyznonexistentfoo");

    const empty = container.querySelector(".settings-nav-search-empty");
    expect(empty).not.toBeNull();
    expect(empty?.textContent).toContain("未找到相关设置");
    expect(container.querySelectorAll(".settings-nav-item").length).toBe(0);
  });

  it("clears search query on Escape key inside search input", async () => {
    renderModal();

    await typeQuery("通知");
    expect(searchInput().value).toBe("通知");
    await press("Escape");

    expect(searchInput().value).toBe("");
    expect(container.querySelectorAll(".settings-nav-item").length).toBe(11);
  });

  it("ignores Enter during composition and selects the result after composition ends", async () => {
    renderModal();

    await typeQuery("翻译");
    await press("Enter", { isComposing: true });
    expect(container.querySelector('[data-settings-nav="language"]')).not.toBeNull();
    await press("Enter");

    expect(container.querySelector('[data-settings-nav="translation"]')).not.toBeNull();
    expect(searchInput().value).toBe("");
  });

  it("opens and focuses a selected CLI permission result by keyboard", async () => {
    renderModal({ demoMode: false });

    await typeQuery("CLI");
    await press("ArrowDown");
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.getAttribute("data-settings-search-result")).toBe("connections-cli");
    await press("ArrowDown");
    const option = container.querySelector('[data-settings-search-result="connections-cli-permissions"]');
    expect(searchInput().getAttribute("aria-activedescendant")).toBe(option?.id);
    await press("Enter");
    await nextFrame();

    expect(container.querySelector("#connections-cli-tab")?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement?.id).toBe("agent-cli-access-level-conn");
  });

  it("activates a different connection tab when already in the same category", async () => {
    renderModal({ demoMode: false });

    await typeQuery("已授权客户端");
    await pressResult("connections-pairings");
    expect(container.querySelector("#connections-pairings-panel")).not.toBeNull();

    await typeQuery("MCP 访问权限");
    await pressResult("connections-mcp-permissions");
    await nextFrame();
    expect(container.querySelector("#connections-mcp-tab")?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement?.id).toBe("agent-mcp-access-level-conn");
  });

  it("lands on the ChatGPT subscription card via its SIWC alias", async () => {
    renderModal({ demoMode: false });

    await typeQuery("SIWC");
    await pressResult("chatgpt-plan");
    await nextFrame();

    expect(container.querySelector("#settings-nav-models")?.getAttribute("aria-current")).toBe("true");
    expect(document.activeElement?.id).toBe("models-chatgpt-plan-title");
  });
});
