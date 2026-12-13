import {
  createAgentError,
  type AgentError,
  type CallerContext,
  type ConfirmationRequest,
  type ExternalConfirmationPrompt,
  type ExternalPairingSummary,
} from "@nami/agent-contracts";
import type { DatabaseHandle } from "../db.js";
import { getAppSettings } from "../settings.js";
import type { ImmutableGuiConfirmationStore } from "./confirmations.js";

export type ExternalConfirmationOptions = {
  externalConfirmation?: Readonly<{
    request: (input: ExternalConfirmationPrompt) => Promise<"approve" | "reject">;
  }>;
  listExternalPairings?: () => readonly ExternalPairingSummary[] | Promise<readonly ExternalPairingSummary[]>;
};

type ConfirmationContext = ExternalConfirmationOptions & {
  db: DatabaseHandle;
  caller: CallerContext;
  confirmation: ConfirmationRequest;
  store: ImmutableGuiConfirmationStore;
  confirmationDeadlineMs?: number;
};

const expired = () => createAgentError({
  code: "CONFIRMATION_EXPIRED",
  message: "The external confirmation expired before the operation could be approved. No change was made.",
});

async function checkPairing(context: ConfirmationContext): Promise<AgentError | undefined> {
  if (!context.listExternalPairings) return;
  const pairings = await context.listExternalPairings();
  const pairing = pairings.find((item) => item.clientId === context.caller.callerId);
  if (!pairing || pairing.revokedAt) {
    return createAgentError({ code: "PAIRING_REVOKED", message: "The calling client is no longer paired." });
  }
  if (pairing.expiresAt && Date.parse(pairing.expiresAt) <= Date.now()) {
    return createAgentError({ code: "PAIRING_EXPIRED", message: "The calling client's pairing has expired." });
  }
  if (context.confirmation.accountIds.some((id) => !pairing.accountIds.includes(id))) {
    return createAgentError({ code: "SCOPE_DENIED", message: "The approved account scope has changed." });
  }
}

/** Only the winner of the bounded wait may record a decision. A late native
 * dialog or pairing lookup cannot resume the write after its caller timed out. */
export async function confirmExternalWrite(context: ConfirmationContext): Promise<AgentError | undefined> {
  const { caller, confirmation, externalConfirmation } = context;
  if (!externalConfirmation) {
    return createAgentError({
      code: "NOT_SUPPORTED",
      message: "The desktop host cannot confirm external write operations right now.",
      retryable: true,
      suggestion: "Start (or focus) the Nami Mail desktop app so it can show the confirmation dialog, then retry this call.",
    });
  }
  const deadlineMs = Math.min(Date.parse(confirmation.expiresAt), context.confirmationDeadlineMs ?? Infinity);
  const remaining = deadlineMs - Date.now();
  if (!Number.isSafeInteger(remaining) || remaining <= 0) return expired();

  const ask = async () => {
    const decision = await externalConfirmation.request({
      confirmationId: confirmation.id,
      requestId: confirmation.requestId,
      toolName: confirmation.toolName,
      callerLabel: `${caller.kind} · ${caller.callerId}`,
      deadlineMs,
      ...confirmation.preview,
    });
    if (Date.now() >= deadlineMs) return expired();
    if (decision !== "approve") {
      return createAgentError({
        code: "CONFIRMATION_REJECTED",
        message: "The desktop user rejected the external write operation.",
        suggestion: "A person in the Nami Mail app declined this operation. Check with them before retrying.",
      });
    }
    return checkPairing(context);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let error: AgentError | undefined;
  try {
    const timeout = new Promise<AgentError>((resolve) => {
      timer = setTimeout(() => resolve(expired()), remaining);
    });
    error = await Promise.race([ask(), timeout]);
  } catch {
    error = createAgentError({ code: "CONFIRMATION_REJECTED", message: "The desktop approval could not be verified." });
  } finally {
    clearTimeout(timer);
  }

  if (!error) {
    const settings = getAppSettings(context.db);
    const level = caller.kind === "mcp" ? settings.agentMcpAccessLevel : settings.agentCliAccessLevel;
    if (level === "read-only") {
      error = createAgentError({ code: "PERMISSION_DENIED", message: "Write access was removed while awaiting approval." });
    }
  }
  if (Date.now() >= deadlineMs) error = expired();
  try {
    context.store.recordExternalDecision({
      confirmationId: confirmation.id,
      requestId: confirmation.requestId,
      decision: !error ? "approved" : error.code === "CONFIRMATION_EXPIRED" ? "expired" : "rejected",
      decidedAt: new Date().toISOString(),
      immutablePayloadHash: confirmation.immutablePayloadHash,
    }, caller);
  } catch {
    return error ?? createAgentError({ code: "CONFIRMATION_REJECTED", message: "The desktop approval could not be recorded." });
  }
  return error;
}
