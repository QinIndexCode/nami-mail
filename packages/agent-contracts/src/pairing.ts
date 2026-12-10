import { z } from "zod";
import { agentAccessLevelSchema } from "./caller.js";
import { timestampSchema } from "./primitives.js";

/**
 * Non-secret summary of one external CLI/MCP pairing. It crosses the desktop
 * Broker → local server → renderer boundary, so it must never carry keys,
 * counters, or payload material. Revoked entries stay visible so the user can
 * tell a revoked profile from a missing one.
 */
export const externalPairingSummarySchema = z.object({
  clientId: z.string().trim().min(1).max(160),
  createdAt: timestampSchema,
  expiresAt: timestampSchema.optional(),
  revokedAt: timestampSchema.optional(),
  accountIds: z.array(z.string().trim().min(1).max(128)).min(1).max(100),
}).strict();

export type ExternalPairingSummary = z.infer<typeof externalPairingSummarySchema>;

export const externalPairingConfirmationPrefix = "external-pairing:";

/** The desktop host's display snapshot. No credential or decision capability crosses into the renderer. */
export const externalPairingPromptSchema = z.object({
  confirmationId: z.string().startsWith(externalPairingConfirmationPrefix).max(128),
  operation: z.enum(["pair", "revoke"]),
  profile: z.string().min(1).max(64),
  fingerprint: z.string().regex(/^[0-9A-F]{16}$/),
  accountIds: z.array(z.string().min(1).max(128)),
  accessLevels: z.object({ cli: agentAccessLevelSchema, mcp: agentAccessLevelSchema }).strict(),
  expiresAt: timestampSchema,
  reviewUpdated: z.boolean().optional(),
}).strict();

export type ExternalPairingPrompt = z.infer<typeof externalPairingPromptSchema>;
