// @vitest-environment jsdom
/**
 * Composition test for the shell's push-stream binding.
 *
 * `useAppRealtimeSync` routes every task/mail frame through the shell's one
 * visibility-gated refresh entry point. The regression this pins: a settled
 * task arriving while the window is hidden must still update the cloud-sync
 * panel locally, but must not start a mailbox read in the background; the
 * single catch-up runs on the first visibilitychange. The gate under test is
 * the production `useCoalescedRefresh`, not a stub, so the composition is the
 * real one App.tsx mounts.
 */
import type { VerificationMailNotice } from "@nami/agent-contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as apiModule from "../api";
import type { DeliveryTaskList } from "../batchJobTypes";
import { AutoReplyToastStack } from "../AutoReplyToastStack";
import { COPY_FEEDBACK_MS } from "../CopyButton";
import { I18nProvider } from "../i18n";
import { useCoalescedRefresh } from "../useCoalescedRefresh";
import { VerificationMailToast } from "../VerificationMailToast";
import { useAppRealtimeSync } from "./useAppRealtimeSync";
import { verificationNoticeKey } from "./useVerificationMailNotices";

const mocks = vi.hoisted(() => ({ taskList: vi.fn(), request: vi.fn() }));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof apiModule>();
  return {
    ...actual,
    request: mocks.request,
    api: { ...actual.api, taskList: mocks.taskList },
  };
});

// jsdom's document.hidden has no public setter; back it with a flag.
let hidden = false;

type FakeSource = {
  listeners: Map<string, Array<(event: MessageEvent<string>) => void>>;
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  addEventListener: (type: string, listener: (event: MessageEvent<string>) => void) => void;
  close: () => void;
};

let sources: FakeSource[] = [];

class FakeEventSource implements FakeSource {
  listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    sources.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close(): void {
    // Nothing to release in the fake.
  }
}

const noop = () => undefined;
const translate: (key: string) => string = (key) => key;
const openMail = vi.fn(async () => undefined);

let latest: ReturnType<typeof useAppRealtimeSync> | undefined;
let refreshSpy: ReturnType<typeof vi.fn<() => Promise<void>>>;

function ShellHarness({ pushEnabled = true }: { pushEnabled?: boolean }) {
  const requestRefresh = useCoalescedRefresh(refreshSpy);
  latest = useAppRealtimeSync({
    enabled: true,
    pushEnabled,
    refreshIntervalSeconds: 60,
    isDesktop: false,
    t: translate,
    showToast: noop,
    onRefresh: requestRefresh,
    onSettingsChanged: noop,
    onSyncProgress: noop,
  });
  const { notices, dismiss } = latest.verificationMail;
  if (!notices.length) return null;
  return (
    <I18nProvider>
      <AutoReplyToastStack notices={[]} onDismiss={noop}>
        {notices.map((notice) => <VerificationMailToast key={verificationNoticeKey(notice)} notice={notice} onOpen={openMail} onDismiss={() => dismiss(notice)} />)}
      </AutoReplyToastStack>
    </I18nProvider>
  );
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function mount(pushEnabled = true): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(<ShellHarness pushEnabled={pushEnabled} />); });
}

async function dispatch(name: string, payload: unknown): Promise<void> {
  const listener = sources.at(-1)?.listeners.get(name)?.[0];
  await act(async () => {
    listener?.({ data: JSON.stringify(payload) } as MessageEvent<string>);
    await Promise.resolve();
  });
}

async function restoreVisibility(): Promise<void> {
  hidden = false;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
  });
}

const initialList: DeliveryTaskList = {
  syncing: [{ id: "t1", accountId: "a1", accountEmail: "me@example.com", kind: "move", scope: "batch", status: "running", total: 10, updated: 1, failed: 0, createdAt: 1, completedAt: null, dueAt: null }],
  attention: [],
};

describe("useAppRealtimeSync refresh gating", () => {
  let originalHidden: PropertyDescriptor | undefined;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    hidden = false;
    originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    sources = [];
    latest = undefined;
    refreshSpy = vi.fn<() => Promise<void>>(async () => undefined);
    vi.stubGlobal("EventSource", FakeEventSource);
    mocks.taskList.mockResolvedValue(initialList);
    mocks.request.mockResolvedValue({ items: [] });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    if (originalHidden) Object.defineProperty(document, "hidden", originalHidden);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it("keeps a hidden settlement local and defers the single mailbox read to the restore", async () => {
    await mount();
    expect(latest?.cloudSync.syncing.map((row) => row.id)).toEqual(["t1"]);

    hidden = true;
    await dispatch("task-settled", {
      type: "task-settled",
      payload: { accountId: "a1", taskId: "t1", status: "completed" },
    });

    // The frame's own consequence is local state, so the panel updates even in
    // the background; the expensive mailbox read is what must not start.
    expect(latest?.cloudSync.syncing).toEqual([]);
    expect(refreshSpy).not.toHaveBeenCalled();

    await restoreVisibility();
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it("refreshes immediately when the window is visible", async () => {
    vi.useFakeTimers();
    await mount();

    await dispatch("task-settled", {
      type: "task-settled",
      payload: { accountId: "a1", taskId: "t1", status: "completed" },
    });
    await act(async () => { await Promise.resolve(); });
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(latest?.cloudSync.syncing).toEqual([]);
  });

  it("runs exactly one catch-up for several frames that arrived hidden", async () => {
    await mount();
    hidden = true;
    await dispatch("task-settled", {
      type: "task-settled",
      payload: { accountId: "a1", taskId: "t1", status: "completed" },
    });
    await dispatch("mail-changed", { type: "mail-changed", payload: { accountId: "a1", folders: ["INBOX"] } });
    expect(refreshSpy).not.toHaveBeenCalled();

    await restoreVisibility();
    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it("shows Inbox and Spam verification notices before the full sync completes", async () => {
    vi.useFakeTimers();
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      await mount();
      const expiresAt = Date.now() + 60_000;
      const junk: VerificationMailNotice = {
        messageId: "spam-otp", subject: "Acme sign-in", fromName: "Acme", fromAddress: "login@example.test",
        mailbox: "Junk", uid: 1, uidValidity: "10", incarnation: "2026-01-01T00:00:00.000Z",
        code: "483926", junk: true, source: "body", excerpt: "Your login code is 483926.", expiresAt,
      };
      const inbox: VerificationMailNotice = { ...junk, messageId: "inbox-otp", junk: false, code: null, subject: "Check these verification codes" };
      mocks.request.mockResolvedValue({ items: [inbox, junk] });
      await dispatch("mail.verification.changed", { type: "mail.verification.changed", payload: {} });
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(mocks.request).toHaveBeenLastCalledWith("/api/mail/verification-notices", expect.objectContaining({ signal: expect.any(AbortSignal) }));
      const cards = host.querySelectorAll("article.verification-mail-toast");
      expect(cards).toHaveLength(2);
      expect(cards[0]?.textContent).toContain("疑似验证码邮件");
      expect(cards[0]?.querySelector(".toast-action")).toBeNull();
      expect(cards[1]?.textContent).toContain("垃圾邮件");
      expect(cards[1]?.querySelector(".verification-mail-sender")?.textContent).toBe("login@example.test");
      expect(cards[1]?.textContent).toContain("Your login code is 483926.");
      expect(writeText).not.toHaveBeenCalled();

      const copy = cards[1]?.querySelector<HTMLButtonElement>(".toast-action");
      expect(copy?.textContent).toContain("复制 483926");
      expect(copy?.classList.contains("copy-button")).toBe(true);
      expect(copy?.querySelectorAll(".copy-button-icon svg")).toHaveLength(2);
      const description = copy?.getAttribute("aria-describedby")?.split(" ").map((id) => document.getElementById(id)?.textContent).join(" ");
      expect(description).toContain("Acme sign-in");
      expect(description).toContain("login@example.test");
      await act(async () => { copy?.click(); });
      expect(writeText).toHaveBeenCalledExactlyOnceWith("483926");
      expect(copy?.classList.contains("copied")).toBe(true);
      expect(copy?.textContent).toContain("已复制");
      await act(async () => { await vi.advanceTimersByTimeAsync(COPY_FEEDBACK_MS); });
      expect(copy?.classList.contains("copied")).toBe(false);
      expect(copy?.textContent).toContain("复制 483926");

      await act(async () => { cards[0]?.querySelector<HTMLButtonElement>(".secondary-button")?.click(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(240); });
      expect(openMail).toHaveBeenCalledExactlyOnceWith(inbox);
      await dispatch("mail.synced", { type: "mail.synced", payload: { accountId: "a1" } });
      expect(host.querySelectorAll("article.verification-mail-toast")).toHaveLength(1);

      const replacement: VerificationMailNotice = { ...inbox, uidValidity: "11", incarnation: "2026-01-01T00:01:00.000Z", subject: "Replacement sign-in", code: "721046" };
      mocks.request.mockResolvedValue({ items: [replacement, junk] });
      await dispatch("mail.verification.changed", { type: "mail.verification.changed", payload: {} });
      const fresh = host.querySelectorAll("article.verification-mail-toast");
      expect(fresh).toHaveLength(2);
      expect(fresh[0]?.textContent).toContain("复制 721046");
    } finally {
      if (previousClipboard) Object.defineProperty(navigator, "clipboard", previousClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("picks up a verification email with push disabled and removes it at expiry", async () => {
    vi.useFakeTimers();
    await mount(false);
    const notice: VerificationMailNotice = {
      messageId: "otp", subject: "Verification code: 128460", fromName: "", fromAddress: "sender@example.test",
      mailbox: "INBOX", uid: 2, uidValidity: "10", incarnation: "2026-01-01T00:00:00.000Z",
      code: "128460", junk: false, source: "subject", excerpt: "", expiresAt: Date.now() + 20_000,
    };
    mocks.request.mockResolvedValue({ items: [notice] });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(host.querySelectorAll("article.verification-mail-toast")).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(host.querySelectorAll("article.verification-mail-toast")).toHaveLength(0);
  });
});
