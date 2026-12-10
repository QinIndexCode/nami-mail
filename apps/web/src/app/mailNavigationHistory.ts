import { useEffect, useEffectEvent, type RefObject } from "react";
import { desktopBridge } from "../desktop";
import { isSameMailboxSelection, type MailboxSelection } from "../folderNavigation";
import type { MessageListView } from "../mailListState";
import type { Account, Message } from "../types";

type MailHistoryLocation = MailboxSelection & { messageId: string | null };
type HistoryDirection = "back" | "forward";

const mailViews: ReadonlySet<MessageListView> = new Set([
  "inbox", "unread", "starred", "archived", "snoozed", "attachments",
]);

function readMailHistoryLocation(state: unknown): MailHistoryLocation | undefined {
  if (!state || typeof state !== "object" || !("namiMailLocation" in state)) return;
  const location = state.namiMailLocation as Partial<MailHistoryLocation> | undefined;
  if (!location || typeof location.accountId !== "string" || typeof location.folder !== "string"
    || typeof location.view !== "string" || !mailViews.has(location.view)
    || (location.messageId !== null && typeof location.messageId !== "string")) return;
  return { accountId: location.accountId, folder: location.folder, view: location.view, messageId: location.messageId };
}

function sameLocation(left: MailHistoryLocation, right: MailHistoryLocation): boolean {
  return isSameMailboxSelection(left, right) && left.messageId === right.messageId;
}

export function recordMailNavigation(current: MailHistoryLocation, next: MailHistoryLocation, replace = false): void {
  if (sameLocation(current, next)) return;
  const state = window.history.state;
  if (!replace) {
    const previous = readMailHistoryLocation(state);
    // Opening the first route also records the current list for the browser's Back button.
    if (!previous || !sameLocation(current, previous)) {
      window.history.replaceState({ ...state, namiMailLocation: current }, "");
    }
  }
  const nextState = { ...state, namiMailLocation: next };
  if (replace) window.history.replaceState(nextState, "");
  else window.history.pushState(nextState, "");
}

function desktopHistoryShortcut(event: KeyboardEvent, platform: string | undefined): HistoryDirection | undefined {
  if (event.defaultPrevented || event.isComposing || event.shiftKey || event.ctrlKey) return;
  if (platform === "darwin") {
    if (event.metaKey && !event.altKey) {
      if (event.key === "[") return "back";
      if (event.key === "]") return "forward";
    }
  } else if (event.altKey && !event.metaKey) {
    if (event.key === "ArrowLeft") return "back";
    if (event.key === "ArrowRight") return "forward";
  }
  if (event.altKey || event.metaKey) return;
  if (event.key === "BrowserBack") return "back";
  if (event.key === "BrowserForward") return "forward";
}

type MailNavigationHistoryOptions = {
  accounts: readonly Account[];
  readerOpen: boolean;
  readerRestoreRequest: RefObject<number>;
  isDesktop: boolean;
  desktopPlatform: string | undefined;
  desktopNavigationBlocked: boolean;
  applyMailboxSelection: (next: MailboxSelection, restoreFocus?: boolean) => void;
  readMessage: (id: string) => Message | Promise<Message | undefined>;
  showReader: (message: Message) => void;
};

export function useMailNavigationHistory(options: MailNavigationHistoryOptions): void {
  const { isDesktop, desktopPlatform, readerRestoreRequest } = options;
  const restoreLocation = useEffectEvent(async (event: PopStateEvent) => {
    const target = readMailHistoryLocation(event.state);
    if (!target) return;
    if (target.accountId !== "all" && !options.accounts.some((account) => account.id === target.accountId)) {
      options.applyMailboxSelection({ accountId: "all", folder: "", view: "inbox" });
      return;
    }
    options.applyMailboxSelection(target, !target.messageId && options.readerOpen);
    if (!target.messageId) return;
    const request = readerRestoreRequest.current;
    try {
      const message = await options.readMessage(target.messageId);
      // Leave the list in place if the message disappeared or the user has moved on.
      if (message && request === readerRestoreRequest.current) options.showReader(message);
    } catch {
      // The list was already restored. A deleted or unavailable message has no reader to show.
    }
  });

  const stepDesktopHistory = useEffectEvent((direction: HistoryDirection) => {
    if (options.desktopNavigationBlocked) return;
    const navigation = window.navigation;
    const current = navigation?.currentEntry;
    if (!current) return;
    const offset = direction === "back" ? -1 : 1;
    if (navigation.entries()[current.index + offset]?.sameDocument) window.history.go(offset);
  });

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => void restoreLocation(event);
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
      readerRestoreRequest.current += 1;
    };
  }, [readerRestoreRequest]);

  useEffect(() => {
    if (!isDesktop) return;
    const unsubscribe = desktopBridge()?.onHistoryNavigation?.((direction) => stepDesktopHistory(direction));
    const onKeyDown = (event: KeyboardEvent) => {
      const direction = desktopHistoryShortcut(event, desktopPlatform);
      if (!direction) return;
      event.preventDefault();
      if (!event.repeat) stepDesktopHistory(direction);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      unsubscribe?.();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [desktopPlatform, isDesktop]);
}
