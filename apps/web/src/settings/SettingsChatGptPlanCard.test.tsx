// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatGptPlanCredentialSummary } from "../agentTypes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const credential: ChatGptPlanCredentialSummary = {
  id: "cred-1",
  providerKind: "openai-chatgpt-plan",
  email: "user@example.com",
  subject: "subject-1",
  clientId: "oaiapp_test",
  scopes: ["openid", "chatgpt.tokens.use.direct"],
  status: "ready",
  expiresAt: "2026-12-01T11:00:00.000Z",
  earliestRefreshAt: null,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  lastRefreshedAt: "2026-12-01T10:00:00.000Z",
  backgroundAutoReplyConsentAt: null,
  disconnectRequestedAt: null,
  lastError: null,
};

vi.mock("../api", () => ({
  api: {
    chatGptPlanCredentials: vi.fn(),
    startChatGptPlanConnect: vi.fn(),
    chatGptPlanAttempt: vi.fn(),
    setChatGptPlanConsent: vi.fn(),
    disconnectChatGptPlan: vi.fn(),
    deleteQuarantinedChatGptPlan: vi.fn(),
  },
}));

import { api } from "../api";
import { I18nProvider, translate } from "../i18n";
import SettingsChatGptPlanCard from "./SettingsChatGptPlanCard";

const mockApi = vi.mocked(api);
const t = (key: string, values?: Record<string, unknown>) => translate("zh-CN", key, values as never);

let container: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  mockApi.chatGptPlanCredentials.mockResolvedValue({ items: [credential], quarantined: [] });
  mockApi.setChatGptPlanConsent.mockResolvedValue({
    ok: true,
    item: { ...credential, backgroundAutoReplyConsentAt: "2026-12-01T10:05:00.000Z" },
  });
  mockApi.disconnectChatGptPlan.mockResolvedValue({ ok: true, revokedRemote: true });
  mockApi.deleteQuarantinedChatGptPlan.mockResolvedValue({ ok: true });
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container.remove();
  vi.clearAllMocks();
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

async function render(): Promise<void> {
  root = createRoot(container);
  await act(async () => {
    root!.render(<I18nProvider><SettingsChatGptPlanCard t={t} /></I18nProvider>);
  });
  await flush();
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((node) => node.textContent?.includes(text));
  if (!button) throw new Error(`button ${text} not found`);
  return button;
}

describe("SettingsChatGptPlanCard", () => {
  it("lists credentials and toggles background consent", async () => {
    await render();
    expect(container.textContent).toContain("user@example.com");
    expect(container.textContent).toContain("允许后台自动回复使用此账户额度");

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).not.toBeNull();
    await act(async () => {
      checkbox!.click();
    });
    await flush();

    expect(mockApi.setChatGptPlanConsent).toHaveBeenCalledWith("cred-1", true);
    expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
  });

  it("disconnects a credential and returns to the empty state", async () => {
    await render();
    await act(async () => {
      buttonWithText("断开连接").click();
    });
    await flush();

    expect(mockApi.disconnectChatGptPlan).toHaveBeenCalledWith("cred-1");
    expect(container.textContent).toContain("尚未连接 ChatGPT 账户。");
  });

  it("keeps a credential visible when remote revocation is still pending", async () => {
    mockApi.disconnectChatGptPlan.mockResolvedValueOnce({ ok: true, revokedRemote: false });
    mockApi.chatGptPlanCredentials.mockResolvedValue({
      items: [{ ...credential, status: "disconnecting", disconnectRequestedAt: "2026-12-01T10:00:00.000Z" }],
      quarantined: [],
    });
    await render();
    await act(async () => {
      buttonWithText("断开连接").click();
    });
    await flush();

    expect(container.textContent).toContain("远端撤销失败");
    expect(container.textContent).toContain("user@example.com");
  });

  it("lists and deletes a quarantined record", async () => {
    mockApi.chatGptPlanCredentials.mockResolvedValue({
      items: [],
      quarantined: [{ id: "quarantined-row", reason: "unreadable", version: null }],
    });
    await render();
    expect(container.textContent).toContain("quarantined-row");
    expect(container.textContent).toContain("无法读取的账户记录");

    await act(async () => {
      buttonWithText("删除记录").click();
    });
    await flush();

    expect(mockApi.deleteQuarantinedChatGptPlan).toHaveBeenCalledWith("quarantined-row");
    expect(container.textContent).not.toContain("quarantined-row");
  });

  it("shows a load error without breaking the rest of the card", async () => {
    mockApi.chatGptPlanCredentials.mockRejectedValueOnce(new Error("本地服务不可用"));
    await render();
    expect(container.textContent).toContain("本地服务不可用");
    expect(container.textContent).toContain("连接 ChatGPT 账户");
  });
});
