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
  -- Deliberately unrestricted: new provider kinds must not require a table
  -- rebuild. Writers validate against the kinds this build supports; readers
  -- quarantine a row whose kind they cannot interpret.
  provider_kind TEXT NOT NULL,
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
 * Installs or upgrades the provider-auth tables.
 *
 * v7 → v8 creates the two tables. v8 → v9 rebuilds
 * `agent_provider_credentials` without its single-value provider-kind CHECK;
 * the columns and data are identical, only the constraint is dropped, so a v8
 * Runtime can still read the result (the store's minimum reader stays at 8).
 */
export function migrateChatGptPlanSchema(db: DatabaseHandle, fromVersion = 7): void {
  if (fromVersion >= 8) {
    dropProviderKindConstraint(db);
    return;
  }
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

/** SQLite cannot drop a CHECK, so the table is rebuilt and its rows copied. */
function dropProviderKindConstraint(db: DatabaseHandle): void {
  if (!tableExists(db, "agent_provider_credentials")) {
    db.exec(chatGptPlanSchemaSql);
    return;
  }
  db.exec("ALTER TABLE agent_provider_credentials RENAME TO agent_provider_credentials_v8");
  db.exec(chatGptPlanSchemaSql);
  db.exec(`
    INSERT INTO agent_provider_credentials (
      credential_id, provider_kind, encrypted_payload, crypto_version, created_at, updated_at
    )
    SELECT credential_id, provider_kind, encrypted_payload, crypto_version, created_at, updated_at
    FROM agent_provider_credentials_v8
  `);
  db.exec("DROP TABLE agent_provider_credentials_v8");
}
