// @vitest-environment jsdom
// Keyboard-and-ARIA coverage for the compose dialog: the contact suggestion
// listbox is exposed as a combobox on the To field (aria-expanded/controls/
// activedescendant, arrow navigation, Enter applies) and the template picker
// is announced from its toggle button (aria-expanded/controls/haspopup).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { ComposeModal, COMPOSE_MAXIMIZED_STORAGE_KEY } from "./ComposeModal";
import { durableGet, durableSet } from "./durablePreferences";
import { I18nProvider, translate } from "./i18n";
import type { ComposeDraft } from "./mailUi";
import type { Account, OutboundSubmission } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  contacts: vi.fn(),
  templates: vi.fn(),
  agentProviders: vi.fn(),
  fetch: vi.fn(),
  send: vi.fn(),
  submission: vi.fn(),
  discardDraft: vi.fn(),
}));

// `ApiError` is re-exported from ./api and `errorPresentation` matches on it
// with `instanceof`, so the mock has to carry the real class or every failure
// path throws "right-hand side of instanceof is not callable" instead of
// reporting the failure it was given.
vi.mock("./api", async () => {
  const { ApiError } = await import("./apiTransport");
  return {
    ApiError,
    api: {
      contacts: h.contacts,
      templates: h.templates,
      agentProviders: h.agentProviders,
      discardOutboundAttachments: vi.fn(async () => ({ ok: true })),
      discardDraft: h.discardDraft,
      uploadOutboundAttachment: vi.fn(async (_accountId: string, file: File) => ({
        token: "mock-token-1",
        filename: file.name,
        contentType: file.type || "application/octet-stream",
        size: file.size,
      })),
      send: h.send,
      submission: h.submission,
      saveDraft: vi.fn(async () => ({ ok: true })),
    },
  };
});

const account: Account = {
  id: "account-1",
  email: "me@example.com",
  provider: "imap",
  authMethod: "password",
  providerName: "Example Mail",
  status: "connected",
  lastError: null,
  lastSyncedAt: "2026-08-10T00:00:00.000Z",
  signature: "",
  createdAt: "2026-08-01T00:00:00.000Z",
  folders: [{ path: "INBOX", name: "Inbox", specialUse: "\\Inbox", total: 2, unseen: 1 }],
};

let container: HTMLDivElement;
let root: Root;

function renderCompose(draftText = "", draft: Partial<ComposeDraft> = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const onSent = vi.fn();
  const onClose = vi.fn();
  const onDraftDiscarded = vi.fn();
  const onSubmissionChanged = vi.fn();
  act(() => {
    root.render(
      <I18nProvider>
        <ComposeModal
          accounts={[account]}
          draft={{ to: "", subject: "", text: draftText, ...draft }}
          onClose={onClose}
          onSent={onSent}
          onDraftSaved={() => undefined}
          onDraftDiscarded={onDraftDiscarded}
          onSubmissionChanged={onSubmissionChanged}
        />
      </I18nProvider>,
    );
  });
  return { onSent, onClose, onDraftDiscarded, onSubmissionChanged };
}

const toInput = (): HTMLInputElement => {
  const input = container.querySelector<HTMLInputElement>("#compose-to");
  if (!input) throw new Error("compose-to input not found");
  return input;
};

const typeRecipient = (text: string, input = toInput()) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("no input value setter");
  act(() => {
    input.focus();
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

const bodyInput = (): HTMLTextAreaElement => {
  const textarea = container.querySelector<HTMLTextAreaElement>("#compose-body");
  if (!textarea) throw new Error("compose-body textarea not found");
  return textarea;
};

/** The first toolbar button is the polish affordance; the undo follows it. */
const polishButtons = (): HTMLButtonElement[] =>
  [...container.querySelectorAll<HTMLButtonElement>(".compose-polish-button")];

// The contact lookup is debounced by 180ms before the api call fires.
const settleContactDebounce = async () => {
  await flush();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 220));
  });
  await flush();
};

const pressKey = (key: string) => {
  act(() => {
    toInput().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
};

beforeEach(() => {
  const storage = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, String(value)),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
    },
  });
  h.contacts.mockReset();
  h.templates.mockReset();
  h.agentProviders.mockReset();
  h.fetch.mockReset();
  h.send.mockReset();
  h.submission.mockReset();
  h.discardDraft.mockReset();
  h.discardDraft.mockResolvedValue({ ok: true });
  // Configured by default so the pre-existing cases keep a live toolbar; the
  // polish cases below override this to drive each state.
  h.agentProviders.mockResolvedValue({ items: [{ id: "provider-1", configured: true }], defaultProviderId: "provider-1" });
  h.fetch.mockResolvedValue(jsonResponse({ ok: true, text: "润色后的正文。" }));
  vi.stubGlobal("fetch", h.fetch);
  h.contacts.mockResolvedValue({
    ok: true,
    items: [
      { id: "c-1", name: "Alice Zhang", email: "alice@example.com" },
      { id: "c-2", name: "", email: "bob@example.com" },
    ],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("compose contact suggestions", () => {
  it("announces the expanding suggestion listbox from the To field", async () => {
    renderCompose();
    typeRecipient("ali");
    await settleContactDebounce();

    expect(toInput().getAttribute("aria-autocomplete")).toBe("list");
    expect(toInput().getAttribute("aria-expanded")).toBe("true");
    expect(toInput().getAttribute("aria-controls")).toBe("compose-contact-suggestions");
    expect(toInput().getAttribute("aria-activedescendant")).toBe("compose-contact-suggestion-0");

    const listbox = container.querySelector("#compose-contact-suggestions");
    expect(listbox?.getAttribute("role")).toBe("listbox");
    const first = container.querySelector("#compose-contact-suggestion-0");
    expect(first?.getAttribute("role")).toBe("option");
    expect(first?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector("#compose-contact-suggestion-1")?.getAttribute("aria-selected")).toBe("false");
    expect(first?.textContent).toContain("Alice Zhang");
  });

  it("moves the highlighted suggestion with arrows and applies it with Enter", async () => {
    const { onSent } = renderCompose();
    typeRecipient("ali");
    await settleContactDebounce();

    pressKey("ArrowDown");
    expect(toInput().getAttribute("aria-activedescendant")).toBe("compose-contact-suggestion-1");
    expect(container.querySelector("#compose-contact-suggestion-1")?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector("#compose-contact-suggestion-0")?.getAttribute("aria-selected")).toBe("false");

    pressKey("ArrowUp");
    expect(toInput().getAttribute("aria-activedescendant")).toBe("compose-contact-suggestion-0");

    pressKey("Enter");
    expect(toInput().value).toBe("alice@example.com");
    expect(container.querySelector("#compose-contact-suggestions")).toBeNull();
    expect(toInput().getAttribute("aria-expanded")).toBe("false");
    // Enter applied the highlighted contact instead of submitting the form.
    expect(onSent).not.toHaveBeenCalled();
  });

  it("closes the suggestions with Escape", async () => {
    renderCompose();
    typeRecipient("ali");
    await settleContactDebounce();

    expect(toInput().getAttribute("aria-expanded")).toBe("true");
    pressKey("Escape");
    expect(container.querySelector("#compose-contact-suggestions.closing")).not.toBeNull();
    pressKey("Enter");
    expect(toInput().value).toBe("ali");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 160)); });
    expect(container.querySelector("#compose-contact-suggestions")).toBeNull();
    expect(toInput().getAttribute("aria-expanded")).toBe("false");
    expect(toInput().getAttribute("aria-activedescendant")).toBeNull();
  });

  it("looks up only the trailing recipient token in a multi-recipient field", async () => {
    renderCompose();
    typeRecipient("ada@example.com, wa");
    await settleContactDebounce();

    // The lookup needle is the token after the last separator, not the whole
    // field value, or a completed first address would starve every query.
    expect(h.contacts).toHaveBeenCalledWith("wa", 8);
    expect(toInput().getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps earlier space-separated recipients when applying a suggestion", async () => {
    renderCompose();
    typeRecipient("ada@example.com wa");
    await settleContactDebounce();

    pressKey("Enter");
    // recipients() also splits on whitespace, so the applied address must be
    // appended after the preceding recipient instead of replacing the field.
    expect(toInput().value).toBe("ada@example.com alice@example.com");
  });

  it("opens suggestions on demand when clicking the quick contact picker button", async () => {
    const zh = (key: string) => translate("zh-CN", key);
    renderCompose();
    const btn = container.querySelector<HTMLButtonElement>(".compose-to-input-wrap .compose-contact-picker-btn");
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute("data-tooltip")).toBe(zh("compose.searchContacts"));

    act(() => {
      btn?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(h.contacts).toHaveBeenCalledWith("", 8);
    expect(document.activeElement).toBe(toInput());
    expect(toInput().getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("#compose-contact-suggestions")).not.toBeNull();
  });

  it("supports contact quick search in the CC field", async () => {
    renderCompose("", { cc: "bob" });
    const ccInput = container.querySelector<HTMLInputElement>("#compose-cc");
    expect(ccInput).not.toBeNull();

    const ccBtn = container.querySelector<HTMLButtonElement>(".compose-cc-row .compose-contact-picker-btn");
    expect(ccBtn).not.toBeNull();

    act(() => {
      ccBtn?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(h.contacts).toHaveBeenCalledWith("bob", 8);
    expect(ccInput?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("#compose-cc-contact-suggestions")).not.toBeNull();
  });

  it("shows suggestions only for the focused recipient field", async () => {
    renderCompose("", { cc: "bob" });
    typeRecipient("ali");
    await settleContactDebounce();
    expect(container.querySelector("#compose-contact-suggestions")).not.toBeNull();

    const ccInput = container.querySelector<HTMLInputElement>("#compose-cc")!;
    typeRecipient("bobb", ccInput);
    expect(container.querySelector("#compose-contact-suggestions")).toBeNull();
    await settleContactDebounce();
    expect(container.querySelector("#compose-cc-contact-suggestions")).not.toBeNull();
    expect(container.querySelector("#compose-contact-suggestions")).toBeNull();
  });

  it("keeps suggestions at the picker and closes them when tabbing out of the row", async () => {
    renderCompose();
    typeRecipient("ali");
    await settleContactDebounce();
    const picker = container.querySelector<HTMLButtonElement>(".compose-contact-picker-btn")!;
    act(() => { picker.focus(); });
    expect(container.querySelector("#compose-contact-suggestions")).not.toBeNull();
    act(() => { bodyInput().focus(); });
    expect(container.querySelector("#compose-contact-suggestions")).toBeNull();
    expect(toInput().getAttribute("aria-expanded")).toBe("false");
  });
});

describe("compose template picker", () => {
  it("labels the toggle button and links it to the open listbox", async () => {
    h.templates.mockResolvedValue({
      ok: true,
      items: [{ id: "tpl-1", name: "Weekly report", subject: "Report", body: "Body", createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z" }],
    });
    renderCompose();

    const toggle = container.querySelector<HTMLButtonElement>(".compose-template-toggle");
    if (!toggle) throw new Error("template toggle not found");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-haspopup")).toBe("listbox");
    expect(toggle.getAttribute("aria-controls")).toBeNull();

    act(() => {
      toggle.click();
    });
    await flush();

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe("compose-template-picker");
    const listbox = container.querySelector("#compose-template-picker");
    expect(listbox?.getAttribute("role")).toBe("listbox");
    const option = container.querySelector("#compose-template-option-0");
    expect(option?.getAttribute("role")).toBe("option");
    expect(option?.textContent).toContain("Weekly report");
  });
});

describe("compose drag-and-drop and clipboard paste", () => {
  it("renders drag overlay when files are dragged over and handles drop", async () => {
    renderCompose();
    const card = container.querySelector(".compose-card");
    if (!card) throw new Error("compose-card not found");

    expect(container.querySelector(".compose-drag-overlay")).toBeNull();

    const enterEvent = new Event("dragenter", { bubbles: true });
    Object.defineProperty(enterEvent, "dataTransfer", {
      value: { types: ["Files"], items: [{ kind: "file" }] },
    });
    act(() => {
      card.dispatchEvent(enterEvent);
    });
    expect(container.querySelector(".compose-drag-overlay")).not.toBeNull();

    const file = new File(["test-content"], "test.pdf", { type: "application/pdf" });
    const dropEvent = new Event("drop", { bubbles: true });
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { files: [file] },
    });
    act(() => {
      card.dispatchEvent(dropEvent);
    });
    await flush();
    expect(container.querySelector(".compose-drag-overlay")).toBeNull();
  });

  it("handles image paste from clipboard", async () => {
    renderCompose();
    const card = container.querySelector(".compose-card");
    if (!card) throw new Error("compose-card not found");

    const imageFile = new File(["image-bytes"], "screenshot.png", { type: "image/png" });
    const pasteEvent = new Event("paste", { bubbles: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [
          {
            type: "image/png",
            getAsFile: () => imageFile,
          },
        ],
      },
    });

    act(() => {
      card.dispatchEvent(pasteEvent);
    });
    await flush();
  });
});

describe("compose body polish", () => {
  const ORIGINAL = "Kindly revert back at your earliest convenience.";

  it("explains the unavailable affordance on hover and refuses the click when no model is configured", async () => {
    h.agentProviders.mockResolvedValue({ items: [], defaultProviderId: null });
    const { onSent } = renderCompose(ORIGINAL);
    await flush();

    const button = polishButtons()[0];
    expect(button).toBeDefined();
    // A natively disabled button swallows pointer events, so the affordance is
    // aria-disabled instead: it stays hoverable, which is the whole point.
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.getAttribute("data-tooltip")).toBe("该功能需要配置模型。");

    act(() => button.click());
    await flush();

    expect(h.fetch).not.toHaveBeenCalled();
    expect(bodyInput().value).toBe(ORIGINAL);
    expect(onSent).not.toHaveBeenCalled();
  });

  it("locks and animates the body while the model works, then replaces it and offers an undo", async () => {
    let release: (() => void) | undefined;
    h.fetch.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve(jsonResponse({ ok: true, text: "Please revert at your earliest convenience." }));
    }));
    const { onSent } = renderCompose(ORIGINAL);
    await flush();

    act(() => polishButtons()[0]!.click());
    await flush();

    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(h.fetch.mock.calls[0]?.[1]?.body))).toEqual({ text: ORIGINAL, locale: "zh-CN", markdown: true });
    expect(bodyInput().disabled).toBe(true);
    expect(bodyInput().className).toContain("is-polishing");
    expect(bodyInput().getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      release?.();
      await flush();
    });

    expect(bodyInput().value).toBe("Please revert at your earliest convenience.");
    expect(bodyInput().className).not.toContain("is-polishing");
    expect(onSent).toHaveBeenCalledWith("已润色正文。", "success");

    const undo = polishButtons()[1];
    expect(undo?.textContent).toContain("撤销润色");
    act(() => undo!.click());
    expect(bodyInput().value).toBe(ORIGINAL);
    expect(polishButtons()).toHaveLength(1);
  });

  it("keeps the original body and reports the failure when the model call does not complete", async () => {
    h.fetch.mockResolvedValue(jsonResponse({ ok: false, code: "PROVIDER_ERROR", message: "Polish failed." }, 502));
    const { onSent } = renderCompose(ORIGINAL);
    await flush();

    act(() => polishButtons()[0]!.click());
    await flush();

    expect(bodyInput().value).toBe(ORIGINAL);
    expect(bodyInput().className).not.toContain("is-polishing");
    // No undo is offered: nothing was replaced.
    expect(polishButtons()).toHaveLength(1);
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSent.mock.calls[0]?.[1]).toBe("error");
  });

  it("blocks an over-long body without calling the endpoint", async () => {
    const oversized = "a".repeat(50_001);
    renderCompose(oversized);
    await flush();

    const button = polishButtons()[0]!;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.getAttribute("data-tooltip")).toBe("正文过长，暂时无法润色。");

    act(() => button.click());
    await flush();

    expect(h.fetch).not.toHaveBeenCalled();
    expect(bodyInput().value).toBe(oversized);
  });

  it("reads the endpoint's no_model_configured refusal as configuration advice, not a failure", async () => {
    // The compose window's cached "a model is configured" read can go stale
    // between mount and click (the model was deleted in another window). The
    // 409 is what tells it so, and it has to become the same affordance the
    // hover state would have shown rather than an error toast.
    const { onSent } = renderCompose(ORIGINAL);
    await flush();
    expect(polishButtons()[0]!.getAttribute("aria-disabled")).toBe("false");

    h.fetch.mockResolvedValue(jsonResponse({ ok: false, code: "no_model_configured", message: "该功能需要配置模型。" }, 409));
    act(() => polishButtons()[0]!.click());
    await flush();

    expect(onSent).toHaveBeenCalledWith("该功能需要配置模型。", "error");
    expect(bodyInput().value).toBe(ORIGINAL);
    expect(polishButtons()[0]!.getAttribute("aria-disabled")).toBe("true");
    expect(polishButtons()[0]!.getAttribute("data-tooltip")).toBe("该功能需要配置模型。");
  });
});

/**
 * The send route commits the ledger row and its dispatch task and answers
 * `pending`: the SMTP conversation happens afterwards, on the scheduler. These
 * cases pin what the composer does with that answer, because the old statuses it
 * was written against (`submitting`/`submitted`) can no longer arrive first.
 */
describe("compose send against the durable acceptance", () => {
  const zh = (key: string) => translate("zh-CN", key);

  const queuedSubmission: OutboundSubmission = {
    id: "submission-1",
    accountId: "account-1",
    messageId: "<4d36290a-1af2-40d3-a0de-41b4218dbe1c@example.com>",
    subject: "Quarterly numbers",
    recipients: ["alice@example.com"],
    deliveryStatus: "pending",
    sendAt: null,
    errorCode: null,
    errorMessage: null,
    postSubmitWarning: null,
    submittedAt: null,
    confirmedAt: null,
    createdAt: "2026-08-10T09:00:00.000Z",
    updatedAt: "2026-08-10T09:00:00.000Z",
  };

  const sendButton = (): HTMLButtonElement => {
    const button = container.querySelector<HTMLButtonElement>(".compose-send-main");
    if (!button) throw new Error("compose-send-main button not found");
    return button;
  };

  /** Lets the poll's own 750ms interval elapse, then drains what it resolved. */
  const settlePoll = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
    });
    await flush();
  };

  beforeEach(() => {
    h.send.mockResolvedValue({
      ok: true,
      messageId: queuedSubmission.messageId,
      deliveryStatus: "pending",
      submission: queuedSubmission,
      status: "pending",
      taskId: "task-1",
    });
  });

  it("keeps a BCC-only draft private through the compose request", async () => {
    h.send.mockResolvedValue({ ok: true, submission: { ...queuedSubmission, deliveryStatus: "submitted" } });
    const { onClose } = renderCompose("正文", { accountId: "account-1", bcc: "hidden@example.com" });
    await flush();
    expect(container.querySelector<HTMLInputElement>("#compose-bcc")?.value).toBe("hidden@example.com");
    act(() => sendButton().click());
    await flush();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ to: [], cc: undefined, bcc: ["hidden@example.com"] }));
    expect(onClose).toHaveBeenCalled();
  });

  it("waits for the first attempt before reporting the send and dropping the draft", async () => {
    h.submission.mockResolvedValue({
      ok: true,
      submission: { ...queuedSubmission, deliveryStatus: "submitted", updatedAt: "2026-08-10T09:00:01.000Z" },
    });
    const { onSent, onClose, onDraftDiscarded } = renderCompose("正文", {
      accountId: "account-1",
      to: "alice@example.com",
      sourceDraftId: "draft-1",
    });
    await flush();

    act(() => sendButton().click());
    await flush();

    // The acceptance only queued the send. The server still holds the draft and
    // no attempt has finished, so reporting "sent" (or discarding the draft for
    // the user) here would both lie and lose the mail's only other copy.
    expect(onSent).not.toHaveBeenCalled();
    expect(onDraftDiscarded).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await settlePoll();

    expect(h.submission).toHaveBeenCalledWith("submission-1");
    expect(onDraftDiscarded).toHaveBeenCalledWith("draft-1");
    expect(onSent).toHaveBeenCalledWith(zh("compose.delivery.submitted"), undefined, undefined, "account-1");
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps the window and the draft when the send is still queued, and says so", async () => {
    // The local API can fail between acceptance and the first status read (the
    // record survives it, `pending` is exactly what it holds), and the scheduler
    // can simply not have reached the task yet. Either way the composer must not
    // take the optimistic `pending` for a finished send.
    h.submission.mockRejectedValue(new Error("local service unavailable"));
    const { onSent, onClose, onDraftDiscarded } = renderCompose("正文", {
      accountId: "account-1",
      to: "alice@example.com",
      sourceDraftId: "draft-1",
    });
    await flush();

    act(() => sendButton().click());
    await settlePoll();

    expect(onSent).toHaveBeenCalledWith(zh("compose.delivery.waitingToast"), "info");
    expect(container.querySelector(".form-status.warning")?.textContent).toContain(zh("compose.delivery.waitingNotice"));
    // The draft is the server's to clear once the send actually goes out, and the
    // window stays open so the user can watch it settle.
    expect(onDraftDiscarded).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(sendButton().disabled).toBe(false);
  });

  it("persists maximized state on every change and restores with escape", async () => {
    durableSet(COMPOSE_MAXIMIZED_STORAGE_KEY, null);
    const { onClose } = renderCompose("正文", {
      accountId: "account-1",
      to: "alice@example.com",
    });
    await flush();

    const card = container.querySelector(".compose-card");
    const backdrop = container.querySelector(".compose-backdrop");
    expect(card?.classList.contains("is-maximized")).toBe(false);
    expect(backdrop?.classList.contains("is-maximized")).toBe(false);

    const maximizeBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh("compose.maximize")}"]`);
    expect(maximizeBtn).toBeTruthy();

    act(() => {
      maximizeBtn?.click();
    });
    await flush();

    expect(card?.classList.contains("is-maximized")).toBe(true);
    expect(backdrop?.classList.contains("is-maximized")).toBe(true);
    expect(maximizeBtn?.getAttribute("aria-label")).toBe(zh("compose.restore"));
    expect(durableGet(COMPOSE_MAXIMIZED_STORAGE_KEY)).toBe("true");

    // Press Escape while maximized: restores window instead of closing modal
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    await flush();

    expect(card?.classList.contains("is-maximized")).toBe(false);
    expect(backdrop?.classList.contains("is-maximized")).toBe(false);
    expect(maximizeBtn?.getAttribute("aria-label")).toBe(zh("compose.maximize"));
    expect(durableGet(COMPOSE_MAXIMIZED_STORAGE_KEY)).toBe("false");
    expect(onClose).not.toHaveBeenCalled();

    // Click maximize again -> stores true
    act(() => {
      maximizeBtn?.click();
    });
    await flush();
    expect(card?.classList.contains("is-maximized")).toBe(true);
    expect(durableGet(COMPOSE_MAXIMIZED_STORAGE_KEY)).toBe("true");

    // Restore via button click -> stores false
    act(() => {
      maximizeBtn?.click();
    });
    await flush();
    expect(card?.classList.contains("is-maximized")).toBe(false);
    expect(durableGet(COMPOSE_MAXIMIZED_STORAGE_KEY)).toBe("false");
  });

  it("opens directly in maximized mode when preference was previously stored as true", async () => {
    durableSet(COMPOSE_MAXIMIZED_STORAGE_KEY, "true");
    renderCompose("正文", {
      accountId: "account-1",
      to: "alice@example.com",
    });
    await flush();

    const card = container.querySelector(".compose-card");
    const backdrop = container.querySelector(".compose-backdrop");
    const restoreBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh("compose.restore")}"]`);

    expect(card?.classList.contains("is-maximized")).toBe(true);
    expect(backdrop?.classList.contains("is-maximized")).toBe(true);
    expect(restoreBtn).toBeTruthy();
    expect(durableGet(COMPOSE_MAXIMIZED_STORAGE_KEY)).toBe("true");

    durableSet(COMPOSE_MAXIMIZED_STORAGE_KEY, null);
  });
});
