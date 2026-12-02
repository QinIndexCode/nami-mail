import type { DatabaseHandle } from "../../db.js";
import { requireColumns, tableExists } from "../schema-shape.js";

/**
 * The ChatGPT plan credential tables belong to the SIWC module, not to the
 * Agent store's version file: `schema.ts` only assembles the current shape and
 * dispatches migrations, while this module owns the provider-auth details.
 *
 * The leading and trailing newlines keep the rendered schema readable when the
 * constant is interpolated into `agentStoreSchemaSql`.
 */
export const chatGptPlanSchemaSql = `
CREATE TABLE IF NOT EXISTS agent_provider_credentials (
  credential_id TEXT PRIMARY KEY,
  provider_kind TEXT NOT NULL CHECK (provider_kind IN ('openai-chatgpt-plan')),
  encrypted_payload TEXT NOT NULL,
  crypto_version INTEGER NOT NULL CHECK (crypto_version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- One row per ChatGPT agent host. The identifier is opaque and deliberately
-- shared by every account registration on this installation; it is not a
-- credential and never leaves the local store except in the authorization URL.
CREATE TABLE IF NOT EXISTS agent_siwc_state (
  state_key TEXT PRIMARY KEY,
  state_value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

`;

/**
 * v7 → v8 adds ChatGPT plan credentials and the per-host SIWC state. Creating
 * only the two new tables is enough: every other v7 table already exists, and
 * the caller verifies the complete shape after the migration.
 */
export function migrateChatGptPlanSchema(db: DatabaseHandle): void {
  if (tableExists(db, "agent_provider_credentials") && tableExists(db, "agent_siwc_state")) {
    requireColumns(db, "agent_provider_credentials", [
      "credential_id",
      "provider_kind",
      "encrypted_payload",
      "crypto_version",
      "created_at",
      "updated_at",
    ]);
    requireColumns(db, "agent_siwc_state", [
      "state_key",
      "state_value",
      "updated_at",
    ]);
    return;
  }
  db.exec(chatGptPlanSchemaSql);
}
