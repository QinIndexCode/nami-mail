import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, translate } from "./i18n";
import SettingsModal from "./SettingsModal";
import { expandedThemedSelectOwnsEscape } from "./settings/settings-utils";
import { defaultAppSettings } from "./types";

// The modal renders one category panel at a time and reads the active category
// from localStorage during render. These suites run in the plain node
// environment (no DOM), so the window stub keeps the desktop-runtime probe
// false and lets each describe pin the category whose panel it asserts on.
const categoryStore = vi.hoisted(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    value: {
      location: { search: "" },
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
      },
    },
    configurable: true,
  });
  return store;
});

const zh = (key: string) => translate("zh-CN", key);

function renderSettings(demoMode: boolean): string {
  return renderToStaticMarkup(
    <I18nProvider>
      <SettingsModal
        settings={defaultAppSettings}
        accounts={[]}
        demoMode={demoMode}
        onClose={() => undefined}
        onSettingsChange={() => undefined}
      />
    </I18nProvider>,
  );
}

describe("settings model provider entry", () => {
  beforeEach(() => {
    // R13: the current key is authoritative (the legacy key migrates into it
    // on first read), so tests pin the category through the current key on a
    // cleared store — a legacy-only entry would be overridden by the new key
    // a previous test's migration left behind.
    categoryStore.clear();
    categoryStore.set("nami-mail.settings-category", "agent");
  });

  it("exposes the existing model-provider manager from settings", () => {
    const markup = renderSettings(false);

    expect(markup).toContain('id="agent-settings"');
    expect(markup).toContain(zh("agent.launch"));
    expect(markup).toContain(zh("agent.providers.title"));
    expect(markup).toContain(zh("agent.providers.configure"));
    expect(markup).toContain('class="setting-row"');
  });

  it("does not offer a nonfunctional model configuration route in demo mode", () => {
    const markup = renderSettings(true);

    expect(markup).toContain(zh("agent.demo.actionUnavailable"));
    expect(markup).not.toContain(zh("agent.providers.configure"));
  });

  it("offers an external connections shortcut alongside the assistant permissions", () => {
    const markup = renderSettings(false);

    expect(markup).toContain(zh("settings.connections.title"));
    expect(markup).toContain(`data-tooltip="${zh("settings.connections.agentLink.banner")}"`);
    expect(markup).toContain(zh("settings.connections.agentLink.action"));
  });

  it("shows the external connections panel with MCP setup and tools", () => {
    categoryStore.set("nami-mail.settings-category", "connections");
    const markup = renderSettings(false);

    expect(markup).toContain(zh("settings.connections.title"));
    expect(markup).toContain("namimail pair");
    expect(markup).toContain("cmd.exe");
    expect(markup).toContain("namimail mcp start");
    expect(markup).toContain("namimail_accounts_list");
  });

  it("keeps the desktop-only behavior toggles out of browser mode", () => {
    const markup = renderSettings(false);

    expect(markup).not.toContain('data-settings-nav="desktop"');
    expect(markup).not.toContain(zh("settings.launchAtStartup.label"));
    expect(markup).not.toContain(zh("settings.shortcut.label"));
  });
});

describe("settings per-folder sync limit picker", () => {
  beforeEach(() => {
    categoryStore.clear();
    categoryStore.set("nami-mail.settings-category", "sync");
  });

  it("renders the sync cap picker in the sync section with the default selected", () => {
    const markup = renderSettings(false);

    expect(markup).toContain('aria-labelledby="sync-settings"');
    expect(markup).toContain('id="sync-message-limit"');
    expect(markup).toContain(`aria-label="${zh("settings.sync.limit.label")}"`);
    expect(markup).toContain(zh("settings.sync.limit.description"));
    // The dropdown is a custom combobox; its trigger renders the selected label.
    expect(markup).toContain('class="themed-select-value">2000');
  });

  it("renders the \"all\" label when the persisted value is 0", () => {
    const markup = renderToStaticMarkup(
      <I18nProvider>
        <SettingsModal
          settings={{ ...defaultAppSettings, syncMessageLimit: 0 }}
          accounts={[]}
          demoMode={false}
          onClose={() => undefined}
          onSettingsChange={() => undefined}
        />
      </I18nProvider>,
    );

    expect(markup).toContain(`class="themed-select-value">${zh("settings.sync.limit.all")}`);
  });

  it("explains when the environment overrides the stored picker value", () => {
    const markup = renderToStaticMarkup(
      <I18nProvider>
        <SettingsModal
          settings={{ ...defaultAppSettings, syncMessageLimit: 2000, effectiveSyncMessageLimit: 5000 }}
          accounts={[]}
          demoMode={false}
          onClose={() => undefined}
          onSettingsChange={() => undefined}
        />
      </I18nProvider>,
    );

    expect(markup).toContain('class="settings-note"');
    expect(markup).toContain(translate("zh-CN", "settings.sync.limit.effectiveHint", { limit: 5000 }));
  });

  it("keeps the environment hint hidden while the effective value matches the picker", () => {
    const markup = renderToStaticMarkup(
      <I18nProvider>
        <SettingsModal
          settings={{ ...defaultAppSettings, syncMessageLimit: 2000, effectiveSyncMessageLimit: 2000 }}
          accounts={[]}
          demoMode={false}
          onClose={() => undefined}
          onSettingsChange={() => undefined}
        />
      </I18nProvider>,
    );

    expect(markup).not.toContain('class="settings-note"');
  });
});

describe("settings Escape handling", () => {
  it("leaves Escape to an expanded themed select when capture retargets the key event", () => {
    const combobox = {};
    const control = {
      querySelector: vi.fn((selector: string) => selector === '[role="combobox"][aria-expanded="true"]' ? combobox : null),
    } as unknown as Element;
    const activeSelect = {
      closest: vi.fn((selector: string) => selector === ".select-control" ? control : null),
    } as unknown as Element;

    expect(expandedThemedSelectOwnsEscape(null, activeSelect)).toBe(true);
  });
});
