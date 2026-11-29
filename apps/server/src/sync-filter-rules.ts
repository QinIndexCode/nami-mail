import type { AgentMailEventSink } from "./agent/mail-state-events.js";
import type { DatabaseHandle } from "./db.js";
import { listEnabledFilterRules, matchesFilterRuleConditions } from "./filter-rules.js";
import { serverLog } from "./logging.js";
import type { AccountAccessTokenProvider } from "./mail.js";
import { messagePayloadForRow, type MessagePayload, type MessageStorageRow } from "./message-storage.js";
import { moveMessage, moveMessageToFolder, type MessageMoveResult } from "./sync-moves.js";
import { updateMessageFlags } from "./sync-flags.js";
import type { AcceptedMessagePosition } from "./mailbox-generation.js";

/**
 * The payload and the position it was read with, in one statement.
 *
 * The generation has to come from the same read as the row: this is the
 * acceptance the later write is judged against, and re-reading the cache after
 * the rule matched is exactly how a rebuild hands back the new generation while
 * the id still names the old message.
 */
const FILTER_TARGET_SQL = `
  SELECT m.*, f.uid_validity AS origin_uid_validity
  FROM messages m
  LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.mailbox
  WHERE m.id = ?`;

type FilterTarget = { payload: MessagePayload; accepted: AcceptedMessagePosition };

/**
 * Whether the provider's MOVE result leaves the local position unverified.
 *
 * The remote command may have landed, but the local row cannot be bound to a
 * target UID: no UIDPLUS mapping, a missing/conflicting UIDVALIDITY, or an
 * ambiguous transport failure. Later actions cannot address that target, and
 * the rule must not be reported as a failed move -- a retry would replay it.
 */
function moveAwaitsVerification(moved: MessageMoveResult): boolean {
  return moved.refreshPending || moved.uncertain === true || moved.locationUnverified === true;
}

/**
 * The position a later action may act on after a move.
 *
 * The actions of one rule run on one message in order, and a confirmed move
 * replaces that message's mailbox and UID. Continuing with the pre-move position
 * makes the next action address a UID that no longer exists in that folder, so
 * the guard refuses it and the whole rule fails. A move that is still waiting
 * for reconciliation (no UIDPLUS destination UID) has no verifiable position:
 * that must keep later actions refused rather than let them guess.
 */
function confirmedMovePosition(
  moved: MessageMoveResult,
  previous: AcceptedMessagePosition,
): AcceptedMessagePosition {
  if (typeof moved.uid !== "number") {
    // A move onto the folder the row already sits in is an idempotent no-op:
    // the position did not change, so later actions keep the accepted one.
    if (!moved.uncertain && !moved.locationUnverified && moved.destination === previous.mailbox) return previous;
    throw new Error("The move's new position is not confirmed.");
  }
  // UID and UIDVALIDITY are one fact from the same COPYUID response. Without
  // the generation the UID cannot be attributed to a mailbox epoch, so the
  // next action has nothing safe to address and must not run.
  if (typeof moved.uidValidity !== "string") throw new Error("The move did not report the destination UIDVALIDITY.");
  return { mailbox: moved.destination, uid: moved.uid, uidValidity: moved.uidValidity };
}

function filterTarget(db: DatabaseHandle, masterKey: Buffer, id: string): FilterTarget | undefined {
  const row = db.prepare(FILTER_TARGET_SQL).get(id) as
    | (MessageStorageRow & { origin_uid_validity: string | null })
    | undefined;
  if (!row) return undefined;
  return {
    payload: messagePayloadForRow(row, masterKey),
    accepted: { mailbox: row.mailbox, uid: row.uid, uidValidity: row.origin_uid_validity ?? null },
  };
}

/**
 * Applies enabled filter rules to newly arrived inbox messages after a sync
 * pass has finished. Runs after the per-account sync guard is released so the
 * reused flag/move operations can open their own IMAP session. Each message is
 * handled by at most the first matching rule (in rule position order); a failed
 * action stops that rule's remaining actions but never fails the sync itself,
 * and is logged with the account, message, rule and action: a rule that did not
 * take effect on a new message is a user-visible miss, so it must not be a
 * silent one.
 *
 * These writes stay synchronous, and the exemption covers moves as well as flags
 * (contract §4.7 B1, v41). A rule is a sequence of actions performed in order on
 * one message; routing some through `commitTask` and leaving others inline would
 * let `archive` land after a later `mark_seen` targets the pre-move row, so the
 * rule would act on a copy that no longer holds it. The pass is also server-driven
 * maintenance inside sync, with no user waiting on any one message, so a task per
 * action would be a task storm for no observable immediacy.
 */
export async function applyFilterRulesToNewMessages(
  db: DatabaseHandle,
  masterKey: Buffer,
  accountId: string,
  newMessages: Array<{ id: string }>,
  accessTokenProvider?: AccountAccessTokenProvider,
  agentEvents?: AgentMailEventSink,
): Promise<{ matched: number; failed: number }> {
  const rules = listEnabledFilterRules(db, accountId);
  if (rules.length === 0 || newMessages.length === 0) return { matched: 0, failed: 0 };
  let matched = 0;
  let failed = 0;
  for (const message of newMessages) {
    const target = filterTarget(db, masterKey, message.id);
    if (!target) continue;
    const rule = rules.find((candidate) => matchesFilterRuleConditions(candidate.conditions, target.payload));
    if (!rule) continue;
    let accepted = target.accepted;
    let failedAction: string | undefined;
    try {
      actions: for (const [actionIndex, action] of rule.actions.entries()) {
        failedAction = action.kind;
        switch (action.kind) {
          case "mark_seen":
            await updateMessageFlags(db, masterKey, message.id, { seen: true }, accessTokenProvider, agentEvents, { accepted });
            break;
          case "add_flag":
            await updateMessageFlags(db, masterKey, message.id, { flagged: true }, accessTokenProvider, agentEvents, { accepted });
            break;
          case "archive":
            // The id is derived from (account, mailbox, uid) and UIDs are never
            // reused within one generation, so a same-id row from another
            // message necessarily carries a different generation. The move path
            // refuses a changed frozen generation; `null` (the match observed
            // none) is passed through as frozen none, not back-filled, so an
            // unverifiable acceptance stays refused.
            {
              const moved = await moveMessage(db, masterKey, message.id, "archive", accessTokenProvider, agentEvents, {
                expectedUidValidity: accepted.uidValidity,
              });
              if (moveAwaitsVerification(moved)) {
                // The rule's move is not a failure: the remote command may have
                // landed and the row keeps the pending destination. Only the
                // remaining actions are skipped, because they would address a
                // position that is not verified yet.
                if (actionIndex < rule.actions.length - 1) {
                  serverLog.warn({ accountId, messageId: message.id, ruleId: rule.id, action: failedAction }, "Nami Mail stopped a filter rule at an unverified move position");
                }
                break actions;
              }
              if (actionIndex < rule.actions.length - 1) accepted = confirmedMovePosition(moved, accepted);
            }
            break;
          case "move_to_folder":
            {
              const moved = await moveMessageToFolder(db, masterKey, message.id, action.folderPath, accessTokenProvider, agentEvents, {
                expectedUidValidity: accepted.uidValidity,
              });
              if (moveAwaitsVerification(moved)) {
                if (actionIndex < rule.actions.length - 1) {
                  serverLog.warn({ accountId, messageId: message.id, ruleId: rule.id, action: failedAction }, "Nami Mail stopped a filter rule at an unverified move position");
                }
                break actions;
              }
              if (actionIndex < rule.actions.length - 1) accepted = confirmedMovePosition(moved, accepted);
            }
            break;
        }
      }
      matched += 1;
    } catch (error) {
      failed += 1;
      // This message is new only in this pass and is not retried later, so the
      // log line is the only trace that the rule did not take effect.
      serverLog.warn(
        { accountId, messageId: message.id, ruleId: rule.id, action: failedAction },
        "Nami Mail could not apply a filter rule to a new message",
        error,
      );
    }
  }
  // The per-message lines above say which rule failed on which message; this
  // one line is what makes the count visible without reading the whole log.
  if (failed > 0) serverLog.warn({ accountId, matched, failed }, "Nami Mail applied filter rules with failures");
  return { matched, failed };
}
