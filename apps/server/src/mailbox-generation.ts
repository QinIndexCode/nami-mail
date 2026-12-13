import type { DatabaseHandle } from "./db.js";

/**
 * The mailbox generation (IMAP `UIDVALIDITY`), and the one comparison that makes
 * a cached UID trustworthy.
 *
 * A local message row stores `(mailbox, uid)`. That pair only identifies the
 * message inside one generation: when a provider rebuilds a mailbox, UIDs start
 * over and the same number can belong to a different message. Sync has always
 * handled this for its own writes (`sync.ts` resets the folder's rows when the
 * generation changes), but the paths a user drives -- a flag push, a move, an
 * attachment download -- resolved `(mailbox, uid)` from the cache and wrote to
 * the provider without checking that the cache still described the same
 * generation.
 *
 * The generation is captured when the work is accepted (`folders.uid_validity`,
 * written by the last sync of that folder) and compared against the live value
 * carried by the opened mailbox, under the same lock that guards the command.
 * That ordering is what makes the check meaningful: two "current" values
 * compared at execution time can already agree on the new generation while the
 * queued task still holds an old UID.
 */

/** The wire value of `UIDVALIDITY` as text, or `undefined` when absent/invalid. */
export function uidValidityValue(value: unknown): string | undefined {
  if (typeof value === "bigint") return value.toString();
  // ImapFlow exposes a bigint in production. Accepting an integer here keeps
  // the cache boundary easy to exercise with small test doubles.
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

/** The generation the cache recorded for `(account, mailbox)`, if it ever did. */
export function cachedUidValidity(db: DatabaseHandle, accountId: string, mailbox: string): string | null {
  const row = db
    .prepare("SELECT uid_validity FROM folders WHERE account_id = ? AND path = ?")
    .get(accountId, mailbox) as { uid_validity: string | null } | undefined;
  return row?.uid_validity ?? null;
}

/**
 * Whether `(mailbox, uid)` still means what the cache says it means.
 *
 * Both sides must be present: an unknown generation is not evidence of the same
 * one. A folder the cache never recorded (a first sync of a folder, or a row
 * written before this check existed) therefore fails closed -- the write is
 * refused and a sync fills the value in, which costs one refused attempt and
 * never risks touching another message.
 */
export function sameUidGeneration(expected: string | null | undefined, live: string | undefined): boolean {
  return Boolean(expected) && Boolean(live) && expected === live;
}

/**
 * The generation of the mailbox a client currently has selected, or `undefined`
 * when it reports none.
 *
 * Every SELECT response carries UIDVALIDITY (RFC 3501) and ImapFlow exposes it
 * as a bigint, so production always answers. `undefined` therefore means "this
 * transport does not answer the question" -- an in-process double, or a server
 * that omitted the field -- rather than "a different generation".
 */
export function liveUidValidity(client: { mailbox?: { uidValidity?: unknown } | false | null }): string | undefined {
  const mailbox = client.mailbox;
  if (!mailbox) return undefined;
  return uidValidityValue(mailbox.uidValidity);
}

/**
 * The two ways a caller can know which generation a cached UID belongs to.
 *
 * - `current` is the cache the caller just read while holding the account's
 *   write slot. For an immediate operation that is the generation the local row
 *   was written under, because no sync can rewrite `folders` between that read
 *   and the command.
 * - `accepted` is a value captured together with the identity it judges: the
 *   value a task froze when it was accepted, or the generation a download read
 *   in the same statement as the message row. It is the only evidence that
 *   survives a sync in between, and its absence must not be filled in from the
 *   cache: comparing two values that are both "current" answers "same"
 *   precisely after a rebuild re-pointed the UID.
 */
export type UidGenerationEvidence =
  | { readonly source: "accepted"; readonly value: string | null }
  | { readonly source: "current" };

/**
 * The policy every user-driven command applies once it holds the mailbox lock.
 *
 * A transport that exposes no generation at all cannot prove a rebuild either
 * way, and refusing there would make every command on such a transport fail
 * forever, so it is allowed through -- the same reading `sync.ts` has always used
 * for an absent `UIDVALIDITY`. That grace is about the transport, not about the
 * acceptance: once the provider does answer, a queued task that froze no
 * generation is refused, because nothing can prove which epoch its UID belonged
 * to and the cache cannot supply that fact after the execution has begun. With
 * evidence in hand, a live value that disagrees refuses the command.
 */
export function uidGenerationAllowsWrite(
  evidence: UidGenerationEvidence,
  live: string | undefined,
  cached: string | null = null,
): boolean {
  if (!live) return true;
  if (evidence.source === "accepted") {
    return Boolean(evidence.value) && sameUidGeneration(evidence.value, live);
  }
  return sameUidGeneration(cached, live);
}

/** The fields of a selection entry the removal below needs. */
export type GenerationGuardedEntry = {
  id: string;
  mailbox: string;
  /**
   * The generation the cache recorded for {@link mailbox}. Absent or `null` means
   * no cache value was read, which is judged as no evidence -- fail closed, never
   * "same".
   */
  origin_uid_validity?: string | null;
};

/**
 * The whole identity a write was accepted for, not just its generation.
 *
 * A filter rule matches a message, then acts on it after the sync pass has
 * released its guard. The local id is derived from `(account, mailbox, uid)`, so
 * a rebuilt mailbox can reuse both the id and the number for a different
 * message; the generation is the only field that tells the two apart. Freezing
 * it together with the position is what lets the write path re-check that the
 * row it is about to address is still the one the rule matched.
 */
export type AcceptedMessagePosition = {
  mailbox: string;
  uid: number;
  /** The generation at acceptance; `null` means none was observable. */
  uidValidity: string | null;
};

/**
 * Whether the row a command is about to address is still the one that was
 * accepted.
 *
 * The position half is exact. The generation half is only enforced when
 * acceptance actually observed one: a `null` there is the same "the cache never
 * recorded a generation" case `uidGenerationAllowsWrite` treats as
 * unprovable-rather-than-different, and the live check still refuses it when the
 * provider does report a value.
 */
export function sameAcceptedPosition(
  current: { mailbox: string; uid: number },
  accepted: AcceptedMessagePosition,
  currentGeneration: string | null,
): boolean {
  if (current.mailbox !== accepted.mailbox || current.uid !== accepted.uid) return false;
  // Nothing to contradict: either side absent means the cache cannot testify
  // about the epoch, and the live check still refuses what the provider reports.
  if (accepted.uidValidity === null || currentGeneration === null) return true;
  return sameUidGeneration(accepted.uidValidity, currentGeneration);
}

/** Refuses a write whose row no longer matches the position the caller accepted. */
export function assertAcceptedPosition(
  current: { mailbox: string; uid: number },
  accepted: AcceptedMessagePosition | undefined,
  currentGeneration: string | null,
): void {
  if (accepted && !sameAcceptedPosition(current, accepted, currentGeneration)) {
    throw new Error(UID_GENERATION_CHANGED_ERROR);
  }
}

/**
 * UID and UIDVALIDITY from one COPYUID response are a single fact. `conflict`
 * reports that the cache already names a different destination generation, in
 * which case landing by that UID could bind or de-duplicate the wrong message.
 * A missing UIDVALIDITY is not silence to work around: a bare number cannot be
 * attributed to an epoch, so callers must treat the position as unverified.
 */
export function copyUidEvidence(
  moved: { uid?: number; uidValidity?: bigint },
  cachedGeneration: string | null,
): { uid?: number; uidValidity?: string; conflict: boolean } {
  const uidValidity = typeof moved.uidValidity === "bigint" ? moved.uidValidity.toString() : undefined;
  return { uid: moved.uid, uidValidity, conflict: uidValidity !== undefined && cachedGeneration !== null && cachedGeneration !== uidValidity };
}

/**
 * How a COPYUID response may land one moved message.
 *
 * `confirmed`: the response named a usable destination UID *and* a generation
 * the cache recorded and agrees with, so the row may be rebound to it.
 * `unverified`: the UID is ambiguous or the generation is missing or conflicts.
 * Binding by the number could delete another message's row. The caller must
 * leave the position for reconciliation.
 * `absent`: the server named no UID at all (no UIDPLUS).
 */
export type CopyUidLanding = "confirmed" | "unverified" | "absent";

/** A COPYUID must be one-to-one. Detect collisions before any destination row
 * is replaced, including a collision with an unexpected source in the reply. */
export function duplicateCopyUids(uidMap?: ReadonlyMap<number, number>): ReadonlySet<number> {
  const seen = new Set<number>();
  const duplicates = new Set<number>();
  for (const uid of uidMap?.values() ?? []) {
    if (seen.has(uid)) duplicates.add(uid);
    seen.add(uid);
  }
  return duplicates;
}

export function copyUidLanding(
  moved: { uidValidity?: bigint; uidMap?: ReadonlyMap<number, number> },
  cachedGeneration: string | null,
  destinationUid: number | undefined,
  duplicates = duplicateCopyUids(moved.uidMap),
): CopyUidLanding {
  const namesDestinationUid =
    typeof destinationUid === "number" && Number.isSafeInteger(destinationUid) && destinationUid > 0;
  if (!namesDestinationUid) return "absent";
  if (duplicates.has(destinationUid)) return "unverified";
  const evidence = copyUidEvidence(moved, cachedGeneration);
  return cachedGeneration !== null && !evidence.conflict && evidence.uidValidity !== undefined
    ? "confirmed"
    : "unverified";
}

/** What a queued move froze about the position it accepted. */
export type AcceptedUidGeneration = {
  /** The mailbox the id was accepted in; `null` when the row predates the column. */
  mailbox: string | null;
  /** The generation that mailbox carried then; `null` when acceptance froze none. */
  uidValidity: string | null;
};

/**
 * Which evidence judges one move entry.
 *
 * A frozen value is evidence only while the entry still sits in the mailbox it
 * was accepted in. A known different mailbox means another task re-positioned
 * the message and the current number was written under the cache's generation;
 * a `null` mailbox is not "same", it is unknown, and is judged as an acceptance
 * that froze nothing -- which refuses.
 */
export function moveAcceptanceEvidence(
  entry: { id: string; mailbox: string },
  accepted?: ReadonlyMap<string, AcceptedUidGeneration>,
): UidGenerationEvidence {
  const frozen = accepted?.get(entry.id);
  if (!frozen) return { source: "current" };
  if (frozen.mailbox !== null && frozen.mailbox !== entry.mailbox) return { source: "current" };
  return { source: "accepted", value: frozen.uidValidity };
}

/**
 * Removes, in place, every entry whose UID generation cannot be proven, and
 * returns them.
 *
 * The acceptance-time value wins because it is the only one a rebuild cannot
 * have re-written in the meantime; an entry that never froze one is refused
 * rather than judged by the cache. Callers are expected to settle the returned
 * entries as refused and to ask for the sync that gives them a current position.
 */
export function partitionRefusedByGeneration<E extends GenerationGuardedEntry>(
  entries: E[],
  live: string | undefined,
  accepted?: ReadonlyMap<string, AcceptedUidGeneration>,
): E[] {
  const refused = entries.filter((entry) =>
    !uidGenerationAllowsWrite(
      moveAcceptanceEvidence(entry, accepted),
      live,
      entry.origin_uid_validity ?? null,
    ));
  if (refused.length === 0) return refused;
  const allowed = entries.filter((entry) => !refused.includes(entry));
  entries.length = 0;
  entries.push(...allowed);
  return refused;
}

/**
 * Throws unless the opened mailbox still carries the generation the caller
 * expected. The throw is the whole effect: callers that claimed an intent clear
 * it first, because nothing has been sent.
 *
 * `expected` omitted means an immediate operation (the cache is the evidence);
 * `null` means a queued task froze no generation, which is refused rather than
 * back-filled whenever the provider reports one.
 */
export function refuseRebuiltMailbox(
  db: DatabaseHandle,
  accountId: string,
  mailbox: string,
  client: { mailbox?: { uidValidity?: unknown } | false | null },
  expected?: string | null,
): void {
  const live = liveUidValidity(client);
  const allowed = expected === undefined
    ? uidGenerationAllowsWrite({ source: "current" }, live, cachedUidValidity(db, accountId, mailbox))
    : uidGenerationAllowsWrite({ source: "accepted", value: expected }, live);
  if (allowed) return;
  throw new Error(UID_GENERATION_CHANGED_ERROR);
}

/** Refusal text for a command whose mailbox was rebuilt since it was accepted.
 *
 * Retryable from the user's point of view, not from the scheduler's: the task
 * that carried this write gives the selection back and a sync re-learns the
 * folder, so acting again is the fix rather than the same failure repeating.
 * The write paths kick that sync themselves; a download cannot, so the wording
 * asks for it without claiming one has started. */
export const UID_GENERATION_CHANGED_ERROR =
  "邮箱已被服务器重建，邮件位置可能已变化，请同步该邮箱后重试。";
