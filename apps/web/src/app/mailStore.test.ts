import { describe, expect, it } from "vitest";
import type { Account, Message, Stats } from "../types";
import type { MessageListQuery } from "../mailListState";
import { matchesServerMessageQuery } from "../mailListState";
import { deriveDemoCounts } from "./demoCounts";
import { createMailStore, type MailStore, type MailStoreOptions, type SnapshotContext } from "./mailStore";

const accounts: Account[] = [
  {
    id: "account-1",
    email: "me@example.com",
    provider: "example",
    authMethod: "password",
    providerName: "Example Mail",
    status: "connected",
    lastError: null,
    lastSyncedAt: null,
    signature: "",
    createdAt: "2026-07-22T00:00:00.000Z",
    folders: [
      { path: "INBOX", name: "收件箱", specialUse: "\\Inbox", total: 3, unseen: 2 },
      { path: "Archive", name: "归档", specialUse: "\\Archive", total: 4, unseen: 0 },
    ],
  },
];

const unreadMessage: Message = {
  id: "message-1",
  accountId: "account-1",
  accountEmail: "me@example.com",
  providerName: "Example Mail",
  mailbox: "INBOX",
  uid: 1,
  subject: "Project update",
  from: { name: "Alice", address: "alice@example.com" },
  to: [],
  cc: [],
  sentAt: "2026-07-22T00:00:00.000Z",
  snippet: "Read me",
  textBody: "Read me",
  htmlBody: "",
  flags: [],
  seen: false,
  flagged: false,
  hasAttachments: false,
  attachments: [],
  size: 1,
};

const secondInbox: Message = { ...unreadMessage, id: "message-2", uid: 2, sentAt: "2026-07-22T01:00:00.000Z" };
const archivedMessage: Message = { ...unreadMessage, id: "message-3", uid: 3, mailbox: "Archive", sentAt: "2026-07-22T02:00:00.000Z" };
const items = [unreadMessage, secondInbox, archivedMessage];

const stats: Stats = { accounts: 1, messages: 3, unread: 2 };
const inboxQuery: MessageListQuery = { accountId: "all", folder: "", search: "", messageView: "inbox" };

const context = (store: MailStore): SnapshotContext => ({
  query: store.getQuery(),
  recentlyReadIds: new Set(),
  pendingArchiveMoves: [],
});

const row = (store: MailStore, id: string): Message =>
  store.getState().messages.find((message) => message.id === id)!;

function makeStore(options: Partial<MailStoreOptions> = {}): MailStore {
  const store = createMailStore({
    reconcile: options.reconcile ?? (async () => undefined),
    deriveCounts: options.deriveCounts,
  });
  store.setQuery(inboxQuery);
  store.adoptSnapshot({ accounts, stats, items, total: 3, nextCursor: null }, context(store));
  return store;
}

describe("mail store", () => {
  it("counts every global search hit from Unread, even after marking a hit as read", () => {
    const store = makeStore();
    store.setQuery({ ...inboxQuery, messageView: "unread", searchScope: "all", search: "project" });
    const request = context(store);
    store.adoptSnapshot({ accounts, stats, items, total: 3, nextCursor: null }, request);
    store.applySeen([unreadMessage.id], true);
    expect(store.getState().total).toBe(3);
    // A read retained for the Unread view must not enter an unrelated search page.
    store.adoptSnapshot({ accounts, stats, items: [secondInbox], total: 1, nextCursor: null },
      { ...request, recentlyReadIds: new Set([unreadMessage.id]) });
    expect(store.getMessages()).toEqual([secondInbox]);
    store.setQuery({ ...request.query, search: "  " });
    store.applySeen([secondInbox.id], true);
    expect(store.getState().total).toBe(0);
  });

  it("keeps the starred search total in step when the user removes and restores a star", () => {
    const store = makeStore();
    store.setQuery({ ...inboxQuery, messageView: "starred", search: "body-only-token" });
    store.adoptSnapshot({ accounts, stats, items: [{ ...unreadMessage, flagged: true }], total: 4, nextCursor: null }, context(store));
    store.applyFlag([unreadMessage.id], false);
    expect(store.getState().total).toBe(3);
    store.applyFlag([unreadMessage.id], true);
    expect(store.getState().total).toBe(4);
  });

  it("drops the exact stale search hit on a complete refresh and preserves a loaded tail on a partial one", () => {
    const store = makeStore();
    store.setQuery({ ...inboxQuery, search: "only-in-body" });
    const snapshot = { accounts, stats, items: [unreadMessage, secondInbox], total: 2, nextCursor: null };
    store.adoptSnapshot(snapshot, context(store));
    store.mergeSnapshot({ ...snapshot, items: [unreadMessage], nextCursor: "page2" }, context(store));
    expect(store.getState().serverSearchMatches?.ids).toEqual(new Set([unreadMessage.id, secondInbox.id]));
    const firstId = store.getMessages()[0]!.id;
    const remaining = snapshot.items.find((item) => item.id !== firstId)!;
    store.mergeSnapshot({ ...snapshot, items: [remaining], total: 1 }, context(store));
    expect(store.getMessages()).toEqual([remaining]);
    expect(store.getState().serverSearchMatches?.ids).toEqual(new Set([remaining.id]));
  });

  it("derives demo inbox counts without snoozes and counts cross-folder views across the account", () => {
    const store = makeStore({ deriveCounts: deriveDemoCounts });
    store.applyFlag([archivedMessage.id], true);
    store.applySnooze(unreadMessage.id, "2100-01-01T00:00:00.000Z");
    expect(store.sidebarCounts()).toMatchObject({ inbox: 1, unread: 1, starred: 1, snoozed: 1 });
    expect(store.getState().total).toBe(2);
    store.applySnooze(unreadMessage.id, null);
    expect(store.getState().total).toBe(3);
  });

  it("keeps a pending archive copy alongside every confirmed row on a complete refresh", () => {
    const store = makeStore();
    store.setQuery({ ...inboxQuery, messageView: "archived" });
    const snapshot = { ...unreadMessage, mailbox: "Archive", archived: true, movePending: true };
    const pending = { id: snapshot.id, accountId: snapshot.accountId, destination: snapshot.mailbox, snapshot };
    store.mergeSnapshot({ accounts, stats, items: [archivedMessage], total: 1, nextCursor: null },
      { ...context(store), pendingArchiveMoves: [pending] });
    expect(store.getMessages().map((message) => message.id)).toEqual([archivedMessage.id, snapshot.id]);
    expect(store.getState().total).toBe(2);
  });

  it("scopes demo badges to the selected account until a global search starts", () => {
    const another = { ...accounts[0]!, id: "second" };
    const otherMail = { ...secondInbox, accountId: another.id, flagged: true };
    const counts = (search: string) => deriveDemoCounts([unreadMessage, otherMail], [...accounts, another], {
      ...inboxQuery, accountId: unreadMessage.accountId, searchScope: "all", search,
    }).stats;
    expect(counts(" ")).toMatchObject({ accounts: 1, messages: 1, starred: 0 });
    expect(counts("hello")).toMatchObject({ accounts: 2, messages: 2, starred: 1 });
  });

  it("toggles a row's seen flag without touching the server's counters", () => {
    const store = makeStore();
    const before = store.getState();

    store.applySeen([unreadMessage.id], true);

    const after = store.getState();
    expect(after.messages.find((message) => message.id === unreadMessage.id))
      .toMatchObject({ seen: true, flags: ["\\Seen"] });
    // Contract I3: a local toggle changes rows only. The next snapshot brings
    // the folder/unread numbers the server derives from its own target state.
    expect(after.stats).toBe(before.stats);
    expect(after.accounts).toBe(before.accounts);
  });

  it("re-derives demo counters from the rows instead of nudging them", () => {
    const store = makeStore({ deriveCounts: deriveDemoCounts });

    store.applySeen([unreadMessage.id, secondInbox.id], true);

    expect(store.getState().stats).toMatchObject({ accounts: 1, messages: 2, unread: 0 });
    expect(store.getState().accounts[0]?.folders.find((folder) => folder.path === "INBOX"))
      .toMatchObject({ total: 2, unseen: 0 });
  });

  it("toggles the starred flag on exactly the selected rows", () => {
    const store = makeStore();

    store.applyFlag([unreadMessage.id], true);

    expect(row(store, unreadMessage.id)).toMatchObject({ flagged: true, flags: ["\\Flagged"] });
    expect(row(store, secondInbox.id)).toMatchObject({ flagged: false, flags: [] });

    store.applyFlag([unreadMessage.id], false);
    expect(row(store, unreadMessage.id)).toMatchObject({ flagged: false, flags: [] });
  });

  it("retains full-text matches only for the adopted scope and uses them in local count changes", () => {
    const store = makeStore();
    const attachment = { partId: "2", filename: "report.pdf", contentType: "application/pdf", size: 100, related: false, disposition: "attachment" as const };
    const retained = { ...unreadMessage, seen: true, hasAttachments: true, attachments: [attachment] };
    const matching = { ...secondInbox, hasAttachments: true, attachments: [attachment] };
    const query: MessageListQuery = { ...inboxQuery, messageView: "unread", search: "body-only-token", attachmentsOnly: true };

    store.setQuery({ ...query, search: "previous-query" });
    store.adoptSnapshot({ accounts, stats, items: [retained], total: 1, nextCursor: null }, context(store));

    store.setQuery(query);
    const recentlyReadIds = new Set([retained.id]);
    store.adoptSnapshot({ accounts, stats, items: [matching], total: 1, nextCursor: null }, { ...context(store), recentlyReadIds });

    const { messages, serverSearchMatches } = store.getState();
    expect(messages).toContainEqual(retained);
    expect(messages.filter((message) => matchesServerMessageQuery(message, accounts, query, recentlyReadIds, serverSearchMatches?.ids)))
      .toEqual([matching]);
    expect(matchesServerMessageQuery(matching, accounts, query, recentlyReadIds)).toBe(false);
    expect(matchesServerMessageQuery({ ...matching, attachments: [] }, accounts, query, recentlyReadIds, serverSearchMatches?.ids)).toBe(false);

    store.removeMessages([matching.id]);
    expect(store.getState().total).toBe(0);
  });

  it("updates the destination and the active-query total on a move", () => {
    const store = makeStore();

    store.applyMove([unreadMessage.id], "Archive", { mappedUid: 42 });

    expect(row(store, unreadMessage.id)).toMatchObject({ mailbox: "Archive", uid: 42 });
    // One row left the inbox view, so the server-counted total follows without
    // waiting for the round-trip.
    expect(store.getState().total).toBe(2);
  });

  it("marks a Gmail All Mail move archived and a dedicated Archive move not archived", () => {
    const gmailAccounts: Account[] = [{
      ...accounts[0]!,
      folders: [
        { path: "INBOX", name: "Inbox", specialUse: "\\Inbox", total: 3, unseen: 2 },
        { path: "[Gmail]/All Mail", name: "All Mail", specialUse: "\\All", total: 9, unseen: 2 },
      ],
    }];
    const store = createMailStore({ reconcile: async () => undefined });
    store.setQuery(inboxQuery);
    store.adoptSnapshot(
      { accounts: gmailAccounts, stats, items: [unreadMessage], total: 1, nextCursor: null },
      context(store),
    );

    store.applyMove([unreadMessage.id], "[Gmail]/All Mail", { mappedUid: 7 });

    expect(row(store, unreadMessage.id)).toMatchObject({
      mailbox: "[Gmail]/All Mail",
      uid: 7,
      archived: true,
    });
  });

  it("keeps a pending archive move readable and clears it when the row moves to Trash", () => {
    const gmailAccounts: Account[] = [{
      ...accounts[0]!,
      folders: [
        { path: "INBOX", name: "Inbox", specialUse: "\\Inbox", total: 3, unseen: 2 },
        { path: "[Gmail]/All Mail", name: "All Mail", specialUse: "\\All", total: 9, unseen: 2 },
        { path: "[Gmail]/Trash", name: "Trash", specialUse: "\\Trash", total: 1, unseen: 0 },
      ],
    }];
    const archivedPending: Message = {
      ...unreadMessage,
      mailbox: "[Gmail]/All Mail",
      archived: true,
      movePending: true,
    };
    const store = createMailStore({ reconcile: async () => undefined });
    store.setQuery({ accountId: "all", folder: "", search: "", messageView: "archived" });
    store.adoptSnapshot(
      { accounts: gmailAccounts, stats, items: [archivedPending], total: 1, nextCursor: null },
      context(store),
    );

    store.applyMove([archivedPending.id], "[Gmail]/Trash", { movePending: true });

    const moved = row(store, archivedPending.id);
    const query = store.getQuery();
    expect(moved).toMatchObject({ mailbox: "[Gmail]/Trash", archived: false, movePending: true });
    expect(matchesServerMessageQuery(moved, gmailAccounts, query)).toBe(false);
    expect(store.getState().total).toBe(0);
  });

  it("retains an unaddressable archive result as a readable local snapshot", () => {
    const store = makeStore();

    store.applyMove([unreadMessage.id], "Archive", { moveLocationUnverified: true });

    const retained = row(store, unreadMessage.id);
    expect(retained).toMatchObject({ mailbox: "Archive", moveLocationUnverified: true });
    expect(matchesServerMessageQuery(retained, accounts, {
      accountId: "all", folder: "", search: "", messageView: "archived",
    })).toBe(true);
  });

  it("reverses an optimistic move and its total when the server refuses it", () => {
    const store = makeStore();
    store.applyMove([unreadMessage.id], "Archive", { mappedUid: 42 });

    expect(store.restoreMove(unreadMessage.id, unreadMessage, "Archive")).toBe(true);

    expect(row(store, unreadMessage.id)).toEqual(unreadMessage);
    expect(store.getState().total).toBe(3);
  });

  it("leaves state untouched when a reload already restored the row before the rollback", () => {
    const store = makeStore();
    const before = store.getState();

    expect(store.restoreMove(unreadMessage.id, unreadMessage, "Archive")).toBe(false);

    expect(store.getState().messages).toBe(before.messages);
    expect(store.getState().total).toBe(before.total);
  });

  it("can restore the row without touching a total an intervening load already owns", () => {
    const store = makeStore();
    store.applyMove([unreadMessage.id], "Archive");

    expect(store.restoreMove(unreadMessage.id, unreadMessage, "Archive", { adjustTotal: false })).toBe(true);

    expect(row(store, unreadMessage.id)).toEqual(unreadMessage);
    expect(store.getState().total).toBe(2);
  });

  it("refines a confirmed move without re-running the move", () => {
    const store = makeStore();
    store.applyMove([unreadMessage.id], "Archive");

    store.confirmMove(unreadMessage.id, { mappedUid: 99, movePending: true, moveLocationUnverified: true });

    expect(row(store, unreadMessage.id)).toMatchObject({
      mailbox: "Archive",
      uid: 99,
      movePending: true,
      moveLocationUnverified: true,
    });
    expect(store.getState().total).toBe(2);
  });

  it("drops rows at acceptance and restores refused ones at their sorted positions", () => {
    const store = makeStore();

    store.removeMessages([unreadMessage.id]);
    expect(store.getState().messages.map((message) => message.id)).toEqual(["message-3", "message-2"]);
    expect(store.getState().total).toBe(2);

    store.restoreMessages([unreadMessage], "newest");
    expect(store.getState().messages.map((message) => message.id)).toEqual(["message-3", "message-2", "message-1"]);
    expect(store.getState().total).toBe(3);
  });

  it("keeps a refused restore from duplicating a row the reload already brought back", () => {
    const store = makeStore();

    store.removeMessages([unreadMessage.id]);
    store.restoreMessages([unreadMessage], "newest");
    store.restoreMessages([unreadMessage], "newest");

    expect(store.getState().messages.filter((message) => message.id === unreadMessage.id)).toHaveLength(1);
  });

  it("derives sidebar badges and selection counts from the target state", () => {
    const store = makeStore();
    store.applyFlag([unreadMessage.id, secondInbox.id], true);

    expect(store.sidebarCounts()).toEqual({ inbox: 3, unread: 2, starred: 0, snoozed: 0, attachments: 0 });

    const derived = store.selectionDerived([unreadMessage.id, secondInbox.id, "unloaded"]);
    expect(derived).toMatchObject({ selected: 3, loaded: 2, unread: 2, starred: 2, withAttachments: 0 });
  });
});
