import type { MessageListQuery } from "../mailListState";

/**
 * One string that is equal only for the same list predicate.
 *
 * Batch selection is cleared when the list changes and survives a refresh of
 * the same list. The cursor belongs to this list but is outside its identity.
 *
 * `JSON.stringify` of an array rather than a joined string: a delimiter would
 * have to be escaped out of every field, and a folder or search containing it
 * would make two predicates share a key. The date bounds collapse `undefined`
 * and `""`, because both mean "no bound".
 */
export function mailListScopeKey(scope: MessageListQuery): string {
  return JSON.stringify([
    scope.accountId,
    scope.folder,
    scope.search,
    scope.messageView,
    scope.searchScope ?? "view",
    scope.attachmentsOnly ?? false,
    scope.attachmentKind,
    scope.after ?? "",
    scope.before ?? "",
  ]);
}
