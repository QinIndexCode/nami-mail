import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db.js";
import {
  AGENT_STORE_SCHEMA_VERSION,
  applyAgentStoreSchema,
} from "../src/agent/schema.js";

describe("ChatGPT plan schema", () => {
  it("migrates a v7 store by adding only the SIWC tables", () => {
    const db = openDatabase(":memory:");
    applyAgentStoreSchema(db, "2026-12-01T00:00:00.000Z");
    db.exec(`
      DROP TABLE agent_provider_credentials;
      DROP TABLE agent_siwc_state;
      UPDATE agent_store_schema
      SET schema_version = 7, minimum_reader_version = 7
      WHERE id = 1;
    `);

    applyAgentStoreSchema(db, "2026-12-01T00:00:00.000Z");

    const row = db.prepare("SELECT schema_version FROM agent_store_schema WHERE id = 1").get() as {
      schema_version: number;
    };
    expect(row.schema_version).toBe(AGENT_STORE_SCHEMA_VERSION);
    const tables = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN ('agent_provider_credentials', 'agent_siwc_state')
      ORDER BY name
    `).all();
    expect(tables).toEqual([
      { name: "agent_provider_credentials" },
      { name: "agent_siwc_state" },
    ]);
    db.close();
  });
});
