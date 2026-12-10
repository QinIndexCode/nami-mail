// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatGptPlanAttempt, ChatGptPlanCredentialSummary } from "../agentTypes";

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
    chatGptPlanModels: vi.fn(),
    createAgentProvider: vi.fn(),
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

async function render(
  props: Partial<ComponentProps<typeof SettingsChatGptPlanCard>> = {},
): Promise<void> {
  root = createRoot(container);
  await act(async () => {
    root!.render(<I18nProvider><SettingsChatGptPlanCard t={t} {...props} /></I18nProvider>);
  });
  await flush();
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((node) => node.textContent?.includes(text));
  if (!button) throw new Error(`button ${text} not found`);
  return button;
}

describe("SettingsChatGptPlanCard", () => {
  it.each<{ end: string; popupBlocked: boolean; terminal?: ChatGptPlanAttempt }>([
    { end: "completion", popupBlocked: false, terminal: { status: "completed", credentialId: "cred-1", email: "user@example.com" } },
    { end: "failure", popupBlocked: true, terminal: { status: "failed", code: "authorization_denied", message: "测试：授权被拒绝" } },
    { end: "expiry", popupBlocked: true },
  ])("keeps the same authorization link while waiting and clears it after $end", async ({ popupBlocked, terminal }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T07:00:00.000Z"));
    const popup = {
      opener: window,
      closed: false,
      location: { replace: vi.fn() },
      close: vi.fn(() => { popup.closed = true; }),
    };
    const openPopup = vi.spyOn(window, "open").mockReturnValue(popupBlocked ? null : popup as unknown as Window);
    const authorizationUrl = "https://auth.openai.com/api/accounts/authorize?state=synthetic-attempt&code_challenge=synthetic-challenge";
    const attemptId = "attempt-test";
    const expiresAt = terminal ? "2026-12-05T07:10:00.000Z" : "2026-12-05T07:00:02.000Z";
    const pending = { status: "pending" as const, authorizationUrl, expiresAt };
    mockApi.startChatGptPlanConnect.mockReset().mockResolvedValueOnce({ attemptId, authorizationUrl, expiresAt });
    mockApi.chatGptPlanAttempt.mockReset()
      .mockResolvedValue({ ok: true, attempt: pending })
      .mockResolvedValueOnce({ ok: true, attempt: pending })
      .mockResolvedValueOnce({ ok: true, attempt: terminal ?? pending });
    const reopenLink = () => Array.from(container.querySelectorAll("a"))
      .find((link) => link.textContent?.trim() === "重新打开授权页面");

    try {
      await render();
      expect(reopenLink()).toBeUndefined();
      await act(async () => buttonWithText("连接 ChatGPT 账户").click());
      expect(openPopup).toHaveBeenCalled();
      if (!popupBlocked) {
        expect(popup.location.replace).toHaveBeenCalledWith(authorizationUrl);
        popup.close();
      }

      const link = reopenLink();
      expect(link).toBeInstanceOf(HTMLAnchorElement);
      expect(link?.getAttribute("href")).toBe(authorizationUrl);
      expect(link?.target).toBe("_blank");
      expect(link?.relList.contains("noopener")).toBe(true);
      expect(link?.relList.contains("noreferrer")).toBe(true);

      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(mockApi.chatGptPlanAttempt).toHaveBeenNthCalledWith(1, attemptId);
      expect(reopenLink()?.getAttribute("href")).toBe(authorizationUrl);

      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(mockApi.chatGptPlanAttempt.mock.calls).toEqual([[attemptId], [attemptId]]);
      expect(mockApi.startChatGptPlanConnect).toHaveBeenCalledTimes(1);
      expect(reopenLink()).toBeUndefined();
      expect(buttonWithText("连接 ChatGPT 账户").disabled).toBe(false);
      if (!terminal) {
        expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("agent.chatgptPlan.errors.timeout"));
        await act(async () => vi.advanceTimersByTimeAsync(3_000));
        expect(mockApi.chatGptPlanAttempt).toHaveBeenCalledTimes(2);
      }
    } finally {
      openPopup.mockRestore();
      vi.useRealTimers();
    }
  });

  it("binds a model from the selected account only after an explicit request", async () => {
    const refreshProviders = vi.fn();
    mockApi.chatGptPlanModels.mockResolvedValue({
      ok: true,
      items: [{ slug: "gpt-fixture", displayName: "Fixture model" }],
    });
    await render({ providers: [], onProvidersChanged: refreshProviders });
    expect(mockApi.chatGptPlanModels).not.toHaveBeenCalled();

    await act(async () => buttonWithText("获取可用模型").click());
    expect(mockApi.chatGptPlanModels).toHaveBeenCalledWith("cred-1");
    expect(mockApi.createAgentProvider).not.toHaveBeenCalled();

    await act(async () => buttonWithText("添加聊天模型").click());
    expect(mockApi.createAgentProvider).toHaveBeenCalledWith(expect.objectContaining({
      kind: "chatgpt-plan",
      credentialId: "cred-1",
      model: "gpt-fixture",
      label: "Fixture model",
      makeDefault: false,
      allowCloudMailContent: false,
    }));
    expect(refreshProviders).toHaveBeenCalledTimes(1);
    expect(buttonWithText("已添加").disabled).toBe(true);
  });

  it.each([
    {
      locale: "zh-CN",
      description: "预览期间，订阅模型仅支持手动聊天。",
      consentAt: null,
    },
    {
      locale: "en-US",
      description: "During the preview, subscription models are available for manual chat only.",
      consentAt: "2026-12-01T10:05:00.000Z",
    },
  ])("displays the preview limitation without a consent switch for a connected account ($locale)", async ({
    locale,
    description,
    consentAt,
  }) => {
    mockApi.chatGptPlanCredentials.mockResolvedValueOnce({
      items: [{ ...credential, backgroundAutoReplyConsentAt: consentAt }],
      quarantined: [],
    });
    await render({ t: (key, values) => translate(locale, key, values) });
    expect(container.textContent).toContain("user@example.com");
    expect(container.querySelector(".settings-section-title p")?.textContent).toBe(description);
    expect(container.querySelector(".settings-section-title .field-help-icon")).toBeNull();
    expect(container.querySelector('[role="switch"], input[type="checkbox"]')).toBeNull();
    expect(mockApi.setChatGptPlanConsent).not.toHaveBeenCalled();
  });

  it("disconnects a credential and returns to the empty state", async () => {
    const refreshProviders = vi.fn();
    await render({ onProvidersChanged: refreshProviders });
    await act(async () => {
      buttonWithText("断开连接").click();
    });
    await flush();

    expect(mockApi.disconnectChatGptPlan).toHaveBeenCalledWith("cred-1");
    expect(refreshProviders).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("尚未连接 ChatGPT 账户。");
    expect(container.textContent).toContain(t("agent.chatgptPlan.description"));
  });

  it("keeps a credential visible when remote revocation is still pending", async () => {
    mockApi.disconnectChatGptPlan.mockResolvedValueOnce({
      ok: true,
      revokedRemote: false,
      item: { ...credential, status: "disconnecting", disconnectRequestedAt: "2026-12-01T10:00:00.000Z" },
    });
    await render();
    await act(async () => {
      buttonWithText("断开连接").click();
    });
    await flush();

    expect(container.textContent).toContain("远端撤销失败");
    expect(container.textContent).toContain("user@example.com");
    expect(container.textContent).not.toContain(t("agent.chatgptPlan.reconnect"));
    expect(container.querySelector('[role="switch"]')).toBeNull();
    await act(async () => buttonWithText(t("agent.chatgptPlan.retryDisconnect")).click());
    expect(mockApi.disconnectChatGptPlan).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain(t("agent.chatgptPlan.empty"));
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
    expect(container.textContent).not.toContain(t("agent.chatgptPlan.empty"));
    await act(async () => buttonWithText(t("agent.providers.retry")).click());
    expect(container.textContent).toContain("user@example.com");
  });
});
