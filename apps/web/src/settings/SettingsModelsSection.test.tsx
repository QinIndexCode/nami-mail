// @vitest-environment jsdom
/**
 * Behavioural coverage for the settings "models" panel: the card layout, the
 * form round-trip (payload, key visibility), the dirty-form guard a background
 * list refresh must respect, default selection, the two-step delete and the
 * demo-mode notice. (MCP server CRUD lives with SettingsToolsSection, the only
 * surface that renders it.)
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentProviderList, AgentProviderSummary } from "../agentTypes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => {
  const local: AgentProviderSummary = {
    id: "provider-local",
    label: "本机 Ollama",
    kind: "ollama",
    roles: ["chat"],
    supported: true,
    endpoint: "http://127.0.0.1:11434/v1",
    model: "llama3.2",
    timeoutMs: 45_000,
    apiKeyConfigured: false,
    configured: true,
    cloud: false,
    cloudContentConsent: false,
    streaming: true,
    vision: false,
  };
  const cloud: AgentProviderSummary = {
    id: "provider-cloud",
    label: "团队模型",
    kind: "openai-compatible",
    roles: ["chat"],
    supported: true,
    endpoint: "https://models.example.test/v1",
    model: "nami-chat",
    timeoutMs: 30_000,
    apiKeyConfigured: true,
    configured: true,
    cloud: true,
    cloudContentConsent: true,
    streaming: true,
    vision: false,
  };
  return { local, cloud };
});

vi.mock("../api", () => ({
  ApiError: class ApiError extends Error {
    code?: string;
    constructor(message: string, code?: string) {
      super(message);
      this.code = code;
    }
  },
  api: {
    agentProviders: vi.fn(),
    createAgentProvider: vi.fn(),
    updateAgentProvider: vi.fn(),
    checkAgentProvider: vi.fn(),
    deleteAgentProvider: vi.fn(),
    chatGptPlanCredentials: vi.fn(async () => ({ items: [], quarantined: [] })),
    chatGptPlanModels: vi.fn(),
    setChatGptPlanConsent: vi.fn(),
    disconnectChatGptPlan: vi.fn(),
    startChatGptPlanConnect: vi.fn(),
    chatGptPlanAttempt: vi.fn(),
    deleteQuarantinedChatGptPlan: vi.fn(),
  },
}));

import { api } from "../api";
import { I18nProvider, translate } from "../i18n";
import SettingsModelsSection from "./SettingsModelsSection";

const mockApi = vi.mocked(api);
/** Real Chinese copy keeps the assertions honest about what a user reads. */
const t = (key: string, values?: Record<string, unknown>) => translate("zh-CN", key, values as never);

let container: HTMLDivElement;
let root: Root | null = null;
let onProvidersChanged: Mock<(snapshot: AgentProviderList) => void>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  onProvidersChanged = vi.fn();
  mockApi.agentProviders.mockResolvedValue({ items: [h.local, h.cloud], defaultProviderId: h.local.id });
  mockApi.createAgentProvider.mockImplementation(async (input) => ({ ...h.cloud, ...input, id: "provider-new" } as AgentProviderSummary));
  mockApi.updateAgentProvider.mockImplementation(async (id: string, input) => ({ ...h.cloud, ...input, id } as AgentProviderSummary));
  mockApi.checkAgentProvider.mockResolvedValue({ ...h.cloud, health: { state: "ready" } } as AgentProviderSummary);
  mockApi.deleteAgentProvider.mockResolvedValue(undefined as never);
  vi.clearAllMocks();
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

async function render(props: Partial<React.ComponentProps<typeof SettingsModelsSection>> = {}, settle = true): Promise<void> {
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider>
        <SettingsModelsSection
          t={t}
          demoMode={false}
          initialProviders={[]}
          initialDefaultProviderId={null}
          onProvidersChanged={onProvidersChanged}
          // The real host is the settings backdrop. Pointing it at the test
          // container keeps the forms inside `container` for the queries below
          // while still exercising the portal mount they take in the app.
          overlayHostRef={{ current: container }}
          {...props}
        />
      </I18nProvider>,
    );
  });
  if (settle) await flush();
}

const rows = () =>
  Array.from(container.querySelectorAll<HTMLElement>('[data-model-row="provider"][data-provider-id]'));
const byText = (selector: string, text: string) =>
  Array.from(container.querySelectorAll<HTMLElement>(selector)).find((node) => node.textContent?.includes(text));
const query = <T extends Element>(selector: string): T => {
  const node = container.querySelector<T>(selector);
  if (!node) throw new Error(`${selector} not found`);
  return node;
};

function click(node: HTMLElement): void {
  act(() => node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
}

function type(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(prototype.prototype, "value")?.set;
  if (!setter) throw new Error("no value setter");
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(formSelector: string): Promise<void> {
  await act(async () => {
    query<HTMLFormElement>(formSelector).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush();
}

describe("settings models panel", () => {
  it("shows the ChatGPT connect entry and only reads settings on load", async () => {
    await render();

    const selector = '[data-models-card="chatgpt-plan"]';
    expect(query(selector).textContent).toContain(t("agent.chatgptPlan.title"));
    const connect = byText(`${selector} button`, t("agent.chatgptPlan.connect"));
    expect(connect).toBeInstanceOf(HTMLButtonElement);
    expect((connect as HTMLButtonElement).disabled).toBe(false);

    expect(mockApi.agentProviders).toHaveBeenCalledTimes(1);
    expect(mockApi.chatGptPlanCredentials).toHaveBeenCalledTimes(1);
    expect(mockApi.startChatGptPlanConnect).not.toHaveBeenCalled();
    expect(mockApi.chatGptPlanAttempt).not.toHaveBeenCalled();
    expect(mockApi.chatGptPlanModels).not.toHaveBeenCalled();
    expect(mockApi.createAgentProvider).not.toHaveBeenCalled();
    expect(mockApi.setChatGptPlanConsent).not.toHaveBeenCalled();
    expect(mockApi.disconnectChatGptPlan).not.toHaveBeenCalled();
    expect(mockApi.deleteQuarantinedChatGptPlan).not.toHaveBeenCalled();
  });

  it("renders one row per provider with its status summary", async () => {
    await render();

    const providerRows = rows();
    expect(providerRows).toHaveLength(2);
    expect(providerRows[0]!.textContent).toContain("本机 Ollama");
    expect(providerRows[0]!.textContent).toContain("llama3.2");
    expect(providerRows[0]!.getAttribute("data-default")).toBe("true");
    expect(providerRows[1]!.getAttribute("data-default")).toBe("false");
  });

  it("shows the effective consent setting when a cloud endpoint is changed to a loopback proxy", async () => {
    await render();
    click(byText('[data-provider-id="provider-cloud"] .secondary-button', "编辑")!);
    const consent = query<HTMLButtonElement>(`[role="switch"][aria-label="${t("agent.providers.cloud.title")}"]`);
    expect(consent.getAttribute("aria-checked")).toBe("true");
    type(query<HTMLInputElement>("#agent-provider-endpoint"), "http://localhost:8081/v1");
    expect(consent.disabled).toBe(true);
    expect(consent.getAttribute("aria-checked")).toBe("false");
    type(query<HTMLInputElement>("#agent-provider-endpoint"), h.cloud.endpoint);
    expect(consent.disabled).toBe(false);
    expect(consent.getAttribute("aria-checked")).toBe("true");
  });

  it("offers the set-default action only on the non-default provider", async () => {
    await render();

    expect(query<HTMLElement>('[data-provider-id="provider-local"]').textContent).not.toContain("设为默认");
    expect(query<HTMLElement>('[data-provider-id="provider-cloud"]').textContent).toContain("设为默认");
  });

  it("seeds the first frame from the bootstrap preload before the fetch lands", async () => {
    let release: ((value: { items: AgentProviderSummary[]; defaultProviderId: string }) => void) | undefined;
    mockApi.agentProviders.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));

    await render({ initialProviders: [h.local], initialDefaultProviderId: h.local.id }, false);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.textContent).toContain("本机 Ollama");

    await act(async () => {
      release!({ items: [h.local, h.cloud], defaultProviderId: h.local.id });
      await Promise.resolve();
    });
    await flush();
    expect(rows()).toHaveLength(2);
  });

  it("opens the add form, saves the documented payload and then checks the connection", async () => {
    await render();

    click(query('[data-models-card="providers"] .settings-inline-actions button'));
    expect(container.querySelector('[data-models-form="provider"]')).not.toBeNull();

    type(query<HTMLInputElement>("#agent-provider-label"), " 团队模型 ");
    type(query<HTMLInputElement>("#agent-provider-endpoint"), " https://models.example.test/v1 ");
    type(query<HTMLInputElement>("#agent-provider-model"), "nami-chat");
    type(query<HTMLInputElement>("#agent-provider-timeout"), "30000");
    type(query<HTMLInputElement>("#agent-provider-key"), " write-only-secret ");
    await submit('[data-models-form="provider"]');

    expect(mockApi.createAgentProvider).toHaveBeenCalledWith({
      label: "团队模型",
      kind: "openai-compatible",
      endpoint: "https://models.example.test/v1",
      model: "nami-chat",
      timeoutMs: 30_000,
      allowCloudMailContent: false,
      apiKey: "write-only-secret",
      // Empty window/output fields mean "use the model capability": nothing is
      // written back, so the server resolver can fall through to
      // configured ∪ capability instead of a hardcoded 8192/2048.
      modalities: {
        image: false,
        video: false,
        audio: false,
        pdf: false,
      },
    });
    // A save is always followed by a connection check, then a list refresh.
    expect(mockApi.checkAgentProvider).toHaveBeenCalledWith("provider-new");
    expect(onProvidersChanged).toHaveBeenCalled();
    // The verified provider owns the form now: the dialog goes away and its
    // outcome falls back to the card, which is the only place it can be read
    // once the overlay is gone.
    expect(container.querySelector('[data-models-form="provider"]')).toBeNull();
    expect(query('[data-models-card="providers"] .settings-model-feedback.success').textContent)
      .toContain(t("agent.providers.checked"));
  });

  it("blocks the save until the required fields validate", async () => {
    await render();

    click(query('[data-models-card="providers"] .settings-inline-actions button'));
    type(query<HTMLInputElement>("#agent-provider-label"), "缺地址的模型");
    await submit('[data-models-form="provider"]');

    expect(container.querySelector(".settings-note")?.textContent).toContain(t("agent.providers.validation.endpoint"));
    expect(mockApi.createAgentProvider).not.toHaveBeenCalled();
  });

  it("toggles the API key field between masked and plain text", async () => {
    await render();

    click(query('[data-models-card="providers"] .settings-inline-actions button'));
    expect(query<HTMLInputElement>("#agent-provider-key").type).toBe("password");

    click(query('[aria-label="' + t("agent.providers.fields.showKey") + '"]'));
    expect(query<HTMLInputElement>("#agent-provider-key").type).toBe("text");

    click(query('[aria-label="' + t("agent.providers.fields.hideKey") + '"]'));
    expect(query<HTMLInputElement>("#agent-provider-key").type).toBe("password");
  });

  it("keeps a half-typed draft when the mount-time list load lands afterwards", async () => {
    // The load is deliberately slow: the user starts typing before the snapshot
    // arrives, and the refresh must not rebuild the form underneath them.
    let release: ((value: { items: AgentProviderSummary[]; defaultProviderId: string }) => void) | undefined;
    mockApi.agentProviders.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));

    await render({}, false);
    click(query('[data-models-card="providers"] .settings-inline-actions button'));
    type(query<HTMLInputElement>("#agent-provider-label"), "半途输入");
    type(query<HTMLInputElement>("#agent-provider-key"), "typed-before-refresh");

    await act(async () => {
      release!({ items: [h.local, h.cloud], defaultProviderId: h.local.id });
      await Promise.resolve();
    });
    await flush();

    expect(query<HTMLInputElement>("#agent-provider-label").value).toBe("半途输入");
    expect(query<HTMLInputElement>("#agent-provider-key").value).toBe("typed-before-refresh");
  });

  it("promotes another provider to default without touching its stored key", async () => {
    await render();

    click(byText('[data-provider-id="provider-cloud"] .secondary-button', "设为默认")!);
    await flush();

    expect(mockApi.updateAgentProvider).toHaveBeenCalledWith(h.cloud.id, {
      label: h.cloud.label,
      kind: h.cloud.kind,
      endpoint: h.cloud.endpoint,
      model: h.cloud.model,
      timeoutMs: h.cloud.timeoutMs,
      allowCloudMailContent: h.cloud.cloudContentConsent,
      makeDefault: true,
    });
    const payload = mockApi.updateAgentProvider.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.apiKey).toBeUndefined();
    expect(payload.clearApiKey).toBeUndefined();
  });

  it("does not materialize a window on save when the stored provider has none", async () => {
    // h.cloud carries no contextWindowTokens/maxOutputTokens (they are
    // optional). Opening the edit form must leave both inputs blank and a save
    // must not write 8192/2048 back into the configuration.
    await render();

    click(byText('[data-provider-id="provider-cloud"] .secondary-button', "编辑")!);
    await flush();
    expect(query<HTMLInputElement>("#agent-provider-context-window").value).toBe("");
    expect(query<HTMLInputElement>("#agent-provider-max-output").value).toBe("");

    await submit('[data-models-form="provider"]');

    expect(mockApi.updateAgentProvider).toHaveBeenCalledTimes(1);
    const payload = mockApi.updateAgentProvider.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.contextWindowTokens).toBeUndefined();
    expect(payload.maxOutputTokens).toBeUndefined();
  });

  it("sends explicit resets when the stored budget overrides are cleared", async () => {
    const configured = { ...h.cloud, contextWindowTokens: 8_192, maxOutputTokens: 2_048 };
    mockApi.agentProviders.mockResolvedValue({ items: [h.local, configured], defaultProviderId: h.local.id });
    await render();

    click(byText('[data-provider-id="provider-cloud"] .secondary-button', "编辑")!);
    await flush();
    const windowInput = query<HTMLInputElement>("#agent-provider-context-window");
    const outputInput = query<HTMLInputElement>("#agent-provider-max-output");
    expect(windowInput.value).toBe("8192");
    expect(outputInput.value).toBe("2048");
    type(windowInput, "");
    type(outputInput, "");

    await submit('[data-models-form="provider"]');

    expect(mockApi.updateAgentProvider).toHaveBeenCalledExactlyOnceWith(h.cloud.id, expect.objectContaining({
      contextWindowTokens: null,
      maxOutputTokens: null,
    }));
  });

  it("deletes a provider only after the confirm step", async () => {
    await render();

    click(byText('[data-provider-id="provider-cloud"] .danger-button', "删除模型")!);
    expect(mockApi.deleteAgentProvider).not.toHaveBeenCalled();
    expect(container.querySelector(".settings-model-delete-note")).not.toBeNull();

    click(byText('[data-provider-id="provider-cloud"] .danger-button', "再次确认删除")!);
    await flush();
    expect(mockApi.deleteAgentProvider).toHaveBeenCalledWith("provider-cloud");
    expect(onProvidersChanged).toHaveBeenCalled();
  });

  it("closes the open form when the provider it edits is deleted", async () => {
    // A list that actually shrinks, so the post-delete refresh is the signal
    // the orphaned draft has to react to.
    let items: AgentProviderSummary[] = [h.local, h.cloud];
    mockApi.agentProviders.mockImplementation(async () => ({ items, defaultProviderId: h.local.id }));
    mockApi.deleteAgentProvider.mockImplementation(async (id: string) => {
      items = items.filter((provider) => provider.id !== id);
      return { ok: true };
    });
    await render();

    click(byText('[data-provider-id="provider-cloud"] .secondary-button', "编辑")!);
    await flush();
    expect(container.querySelector('[data-models-form="provider"]')).not.toBeNull();

    // Same row, so the refresh has to tear the now-orphaned draft down.
    click(byText('[data-provider-id="provider-cloud"] .danger-button', "删除模型")!);
    click(byText('[data-provider-id="provider-cloud"] .danger-button', "再次确认删除")!);
    await flush();

    expect(mockApi.deleteAgentProvider).toHaveBeenCalledWith("provider-cloud");
    expect(rows()).toHaveLength(1);
    expect(container.querySelector('[data-models-form="provider"]')).toBeNull();
  });


  it("keeps a saved-but-unrefreshed provider visible and still tells the host about it", async () => {
    // The create lands; only the list refresh fails. Closing the dialog as if
    // everything worked left the default model, the agent model picker and the
    // AI-translation switch on the pre-save list, with nothing to retry.
    mockApi.agentProviders.mockResolvedValueOnce({ items: [h.local, h.cloud], defaultProviderId: h.local.id });
    mockApi.agentProviders.mockRejectedValue(new Error("列表服务不可用"));
    await render();

    click(query('[data-models-card="providers"] .settings-inline-actions button'));
    type(query<HTMLInputElement>("#agent-provider-label"), "团队模型");
    type(query<HTMLInputElement>("#agent-provider-endpoint"), "https://models.example.test/v1");
    type(query<HTMLInputElement>("#agent-provider-model"), "nami-chat");
    await submit('[data-models-form="provider"]');

    expect(mockApi.createAgentProvider).toHaveBeenCalledTimes(1);
    // Not a silent success: the dialog is still up, saying what went wrong.
    expect(container.querySelector('[data-models-form="provider"]')).not.toBeNull();
    expect(query('[data-models-form="provider"] .settings-model-feedback.error').textContent)
      .toContain(t("agent.providers.refreshFailed"));
    // ... and the host is not left stale, whatever the list request does.
    expect(onProvidersChanged).toHaveBeenCalled();
    const published = onProvidersChanged.mock.calls.at(-1)![0] as AgentProviderList;
    expect(published.items.map((provider) => provider.id)).toContain("provider-new");
  });

  it("does not create a second provider when the failed-refresh retry is used", async () => {
    mockApi.agentProviders.mockResolvedValueOnce({ items: [h.local, h.cloud], defaultProviderId: h.local.id });
    mockApi.agentProviders.mockRejectedValue(new Error("列表服务不可用"));
    await render();

    click(query('[data-models-card="providers"] .settings-inline-actions button'));
    type(query<HTMLInputElement>("#agent-provider-label"), "团队模型");
    type(query<HTMLInputElement>("#agent-provider-endpoint"), "https://models.example.test/v1");
    type(query<HTMLInputElement>("#agent-provider-model"), "nami-chat");
    await submit('[data-models-form="provider"]');
    expect(mockApi.createAgentProvider).toHaveBeenCalledTimes(1);

    click(byText('[data-models-form="provider"] .settings-model-feedback .secondary-button', t("agent.providers.retry"))!);
    await flush();

    // The row exists on the server already: "retry" re-checks and re-reads the
    // list, it never POSTs a second provider.
    expect(mockApi.createAgentProvider).toHaveBeenCalledTimes(1);
    expect(mockApi.updateAgentProvider).not.toHaveBeenCalled();
    expect(mockApi.checkAgentProvider.mock.calls.length).toBeGreaterThan(1);
  });


  it("surfaces a failed load with a retry affordance", async () => {
    mockApi.agentProviders.mockRejectedValueOnce(new Error("服务不可用"));
    await render();

    expect(query(".settings-model-feedback.error").textContent).toContain("服务不可用");
    click(byText(".settings-model-feedback .secondary-button", t("agent.providers.retry"))!);
    await flush();
    expect(mockApi.agentProviders).toHaveBeenCalledTimes(2);
    expect(rows()).toHaveLength(2);
  });

  it("shows the in-memory notice instead of the live cards in demo mode", async () => {
    await render({ demoMode: true });

    expect(container.querySelector('[data-settings-nav="models"]')).not.toBeNull();
    expect(container.querySelector('[data-models-card="providers"]')).toBeNull();
    expect(container.querySelector('[data-models-card="chatgpt-plan"]')).toBeNull();
    expect(mockApi.agentProviders).not.toHaveBeenCalled();
    expect(mockApi.chatGptPlanCredentials).not.toHaveBeenCalled();
    expect(mockApi.startChatGptPlanConnect).not.toHaveBeenCalled();
    expect(mockApi.chatGptPlanModels).not.toHaveBeenCalled();
  });

  it("allows toggling multimodal input switches (image, video, audio, pdf)", async () => {
    await render();

    click(byText('[data-models-card="providers"] .settings-inline-actions .secondary-button', t("agent.providers.new"))!);
    await flush();

    type(query<HTMLInputElement>("#agent-provider-label"), "多模态模型");
    type(query<HTMLInputElement>("#agent-provider-endpoint"), "https://models.example.test/v1");
    type(query<HTMLInputElement>("#agent-provider-model"), "gemini-pro-vision");

    // Click to expand Advanced Settings
    click(byText(".settings-model-advanced-toggle", t("agent.providers.advanced.title"))!);
    await flush();

    // Verify text is present and locked
    const textPill = query<HTMLButtonElement>(`button[data-tooltip="${t("agent.providers.modalities.textLocked")}"]`);
    expect(textPill).not.toBeNull();
    expect(textPill.disabled).toBe(true);

    // Toggle image and pdf
    click(query<HTMLButtonElement>('button[data-modality="image"]'));
    click(query<HTMLButtonElement>('button[data-modality="pdf"]'));
    await flush();

    await submit('[data-models-form="provider"]');

    expect(mockApi.createAgentProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "多模态模型",
        modalities: {
          image: true,
          video: false,
          audio: false,
          pdf: true,
        },
      }),
    );
  });
});
