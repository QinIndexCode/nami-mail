// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranslationConfiguration, TranslationConfigurationPatch } from "./api";
import { I18nProvider, translate } from "./i18n";
import { localePreferenceStorageKey } from "./localePreference";
import SettingsModal from "./SettingsModal";
import { defaultAppSettings } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const builtins: TranslationConfiguration["providers"] = [
  { id: "google", label: "Google", builtin: true },
  { id: "mymemory", label: "MyMemory", builtin: true },
];
const t = (key: string) => translate("en-US", key);

describe("SettingsModal translation settings", () => {
  let container: HTMLDivElement;
  let root: Root | undefined;
  let server: TranslationConfiguration;
  let writes: TranslationConfigurationPatch[];
  const onClose = vi.fn();
  const onTranslationConfigurationChanged = vi.fn();

  beforeEach(() => {
    onClose.mockClear();
    onTranslationConfigurationChanged.mockClear();
    container = document.createElement("div");
    document.body.append(container);
    window.localStorage.setItem(localePreferenceStorageKey, "en-US");
    server = {
      ok: true, enabled: false, source: "none", endpoint: "", apiKeyConfigured: false, timeoutMs: 25_000,
      primary: "google", backup: "mymemory", providers: builtins,
    };
    writes = [];
    vi.stubGlobal("fetch", vi.fn(async (request: string, init?: RequestInit) => {
      if (!request.endsWith("/api/translation/configuration")) {
        return Response.json({ items: [], pairings: [], defaultProviderId: null });
      }
      if (init?.method === "PUT") {
        const patch = JSON.parse(String(init.body)) as TranslationConfigurationPatch;
        writes.push(patch);
        if (patch.endpoint) {
          server = {
            ...server,
            enabled: true,
            source: "local",
            endpoint: patch.endpoint,
            timeoutMs: patch.timeoutMs ?? server.timeoutMs,
            apiKeyConfigured: Boolean(patch.apiKey),
            providers: [...builtins, { id: "custom", label: "Custom", builtin: false, endpoint: patch.endpoint }],
          };
        } else {
          server = { ...server, primary: patch.primary ?? server.primary, backup: patch.backup ?? server.backup };
        }
      }
      return Response.json(server);
    }));
  });

  afterEach(async () => {
    await unmount();
    container.remove();
    window.localStorage.removeItem(localePreferenceStorageKey);
    vi.unstubAllGlobals();
  });

  const unmount = async () => {
    await act(async () => root?.unmount());
    root = undefined;
  };
  const render = async () => {
    root = createRoot(container);
    await act(async () => root?.render(
      <I18nProvider>
        <SettingsModal
          settings={{ ...defaultAppSettings, locale: "en-US" }}
          accounts={[]}
          categoryRequest={{ category: "translation", nonce: 1 }}
          onClose={onClose}
          onSettingsChange={() => undefined}
          onTranslationConfigurationChanged={onTranslationConfigurationChanged}
        />
      </I18nProvider>,
    ));
  };
  const field = (id: string) => container.querySelector<HTMLInputElement>(`#translation-service-${id}`)!;
  const form = (name: "engine" | "custom") => container.querySelector<HTMLFormElement>(`form[aria-labelledby="settings-translation-${name}"]`)!;
  const submit = (name: "engine" | "custom") => act(async () => form(name).querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  const radio = (role: "primary" | "backup", provider: "google" | "mymemory" | "custom") => {
    const group = form("engine").querySelector(`[role="radiogroup"][aria-label="${t(`settings.translation.${role}`)}"]`);
    return Array.from(group!.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find((button) => button.textContent === t(`settings.translation.provider.${provider}`))!;
  };
  const click = (button: HTMLButtonElement) => act(async () => button.click());
  const setField = (id: string, value: string) => act(async () => {
    const input = field(id);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("saves a distinct MyMemory and Google order with no address and reloads it on reopening", async () => {
    await render();
    expect(field("endpoint").value).toBe("");
    expect(form("custom").checkValidity()).toBe(false);
    expect(form("custom").querySelector('[role="status"]')?.textContent).toBe(t("settings.translation.source.none"));
    expect(form("custom").querySelector(".status-dot.error")).toBeNull();
    expect(radio("primary", "google").getAttribute("aria-checked")).toBe("true");
    expect(radio("backup", "mymemory").getAttribute("aria-checked")).toBe("true");

    await click(radio("primary", "mymemory"));
    expect(radio("primary", "mymemory").getAttribute("aria-checked")).toBe("true");
    expect(radio("backup", "mymemory").getAttribute("aria-checked")).toBe("false");
    expect(radio("backup", "mymemory").disabled).toBe(true);
    expect(radio("backup", "google").getAttribute("aria-checked")).toBe("true");
    await submit("engine");

    expect(writes).toEqual([{ primary: "mymemory", backup: "google" }]);
    expect(container.textContent).toContain(t("settings.translation.orderSaved"));
    expect(onTranslationConfigurationChanged).toHaveBeenCalledOnce();
    await unmount();
    await render();
    expect(radio("primary", "mymemory").getAttribute("aria-checked")).toBe("true");
    expect(radio("backup", "google").getAttribute("aria-checked")).toBe("true");
    expect(field("endpoint").value).toBe("");
  });

  it("preserves a custom-service draft when saving the order and an order draft when saving the custom service", async () => {
    const endpoint = "https://environment.example.com/translate";
    const draft = "https://draft.example.com/translate";
    server = {
      ...server, source: "environment", enabled: true, endpoint, apiKeyConfigured: true,
      providers: [...builtins, { id: "custom", label: "Custom", builtin: false, endpoint }],
    };
    await render();
    expect(form("custom").querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    await setField("endpoint", draft);
    await setField("key", "draft-key");
    await setField("timeout", "24123");
    await click(form("custom").querySelector<HTMLButtonElement>(".translation-key-visibility")!);
    await click(radio("primary", "mymemory"));
    await submit("engine");

    expect(writes).toEqual([{ primary: "mymemory", backup: "google" }]);
    expect(server.source).toBe("environment");
    expect(field("endpoint").value).toBe(draft);
    expect(field("key").value).toBe("draft-key");
    expect(field("key").type).toBe("text");
    expect(field("timeout").value).toBe("24123");
    await click(container.querySelector<HTMLButtonElement>("#settings-nav-language")!);
    await click(container.querySelector<HTMLButtonElement>("#settings-nav-translation")!);
    expect(field("endpoint").value).toBe(draft);

    await click(radio("primary", "custom"));
    await submit("custom");
    expect(writes[1]).toEqual({ endpoint: draft, timeoutMs: 24_123, apiKey: "draft-key" });
    expect(server.primary).toBe("mymemory");
    expect(radio("primary", "custom").getAttribute("aria-checked")).toBe("true");
    expect(field("key").value).toBe("");
    expect(field("key").type).toBe("password");

    const done = Array.from(container.querySelectorAll<HTMLButtonElement>(".settings-footer button"))
      .find((button) => button.textContent === t("settings.done"))!;
    await click(done);
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain(t("settings.confirmation.discardTranslationChangesTitle"));
    expect(onClose).not.toHaveBeenCalled();
  });
});
