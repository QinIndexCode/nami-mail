// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalPairingPrompt } from "@nami/agent-contracts";
import type { DesktopAgentConfirmationResult } from "../desktop";
import { translate } from "../i18n";
import type { Account } from "../types";
import { ExternalPairingDialog } from "./ExternalPairingDialog";

const prompt: ExternalPairingPrompt = {
  confirmationId: "external-pairing:test",
  operation: "pair",
  profile: "default",
  fingerprint: "0123456789ABCDEF",
  accountIds: ["mail"],
  accessLevels: { cli: "full-access", mcp: "read-only" },
  expiresAt: "2026-12-07T10:00:00.000Z",
};

describe("external pairing confirmation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let publish: (value: unknown) => void;
  let publishResult: (result: DesktopAgentConfirmationResult) => void;
  const showToast = vi.fn();
  const onExternalPairingPrompt = vi.fn((listener: (value: unknown) => void) => {
    publish = listener;
    return () => undefined;
  });
  const getExternalPairingPrompt = vi.fn<() => Promise<unknown>>();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    vi.stubGlobal("namiDesktop", {
      getExternalPairingPrompt,
      onExternalPairingPrompt,
      onAgentConfirmationResult: (listener: typeof publishResult) => {
        publishResult = listener;
        return () => undefined;
      },
    });
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
      close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(locale: "en-US" | "zh-CN") {
    await act(async () => {
      root.render(<ExternalPairingDialog
        accounts={[{ id: "mail", email: "owner@example.test" } as Account]}
        t={(key, values) => translate(locale, key, values)}
        showToast={showToast}
      />);
    });
  }

  it("renders the actual English access levels, account scope and pairing result", async () => {
    getExternalPairingPrompt.mockResolvedValue(prompt);
    await render("en-US");
    const dialog = container.querySelector("dialog[open]");
    const rows = [...dialog?.querySelectorAll(".external-pairing-details .setting-row") ?? []];
    expect(rows.map((row) => [row.querySelector("dt")?.textContent, row.querySelector("dd")?.textContent])).toEqual([
      ["Client profile", "default"],
      ["Fingerprint", "0123456789ABCDEF"],
      ["CLI Access Level", "Full access"],
      ["MCP Access Level", "Read-only"],
      ["Authorized accounts", "owner@example.test"],
    ]);
    expect(dialog?.querySelector("p")).toBeNull();
    expect(rows[2]?.querySelector(".field-help-icon")?.getAttribute("data-tooltip"))
      .toBe(translate("en-US", "settings.connections.approval.level.full-access"));
    expect(rows[3]?.querySelector(".field-help-icon")?.getAttribute("data-tooltip"))
      .toBe(translate("en-US", "settings.connections.approval.level.read-only"));
    expect(dialog?.querySelector('[data-nami-agent-confirmation-decision="approve"]')?.textContent).toBe("Authorize");
    expect(document.activeElement?.textContent).toBe("Cancel");

    await act(async () => {
      publish(null);
      publishResult({ confirmationId: prompt.confirmationId, decision: "approve", ok: true });
    });
    expect(container.querySelector("dialog")).toBeNull();
    expect(showToast).toHaveBeenCalledWith(translate("en-US", "settings.connections.approval.paired"), "success");
  });

  it("uses the latest pushed prompt and renders the two write levels in Chinese", async () => {
    let resolveInitial!: (value: unknown) => void;
    getExternalPairingPrompt.mockImplementation(() => new Promise((resolve) => { resolveInitial = resolve; }));
    await render("zh-CN");
    await act(async () => {
      publish({
        ...prompt,
        confirmationId: "external-pairing:updated",
        accessLevels: { cli: "send-confirmed", mcp: "full-access" },
        reviewUpdated: true,
      });
      resolveInitial(prompt);
    });
    const dialog = container.querySelector("dialog[open]");
    expect(dialog?.getAttribute("data-nami-agent-confirmation-id")).toBe("external-pairing:updated");
    expect(dialog?.querySelector(".external-pairing-details .setting-row:nth-child(3)")?.textContent).toBe("CLI 访问权限操作前确认");
    expect(dialog?.querySelector(".external-pairing-details .setting-row:nth-child(4)")?.textContent).toBe("MCP 访问权限完全自动");
    expect(dialog?.querySelector('[role="status"]')?.textContent).toBe("权限或账户范围已更新，请重新确认。");
  });

  it("shows only a close action when no mailboxes are available", async () => {
    getExternalPairingPrompt.mockResolvedValue({ ...prompt, accountIds: [] });
    await render("zh-CN");
    const dialog = container.querySelector("dialog[open]");
    expect(dialog?.textContent).toContain("请先连接至少一个邮箱账户");
    expect(dialog?.querySelector('[data-nami-agent-confirmation-decision="approve"]')).toBeNull();
    expect(dialog?.querySelector('[data-nami-agent-confirmation-decision="reject"]')?.textContent).toBe("关闭");
  });
});
