import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type DatabaseHandle } from "../src/db.js";
import { registerSettingsRoutes } from "../src/routes/settings.js";
import { getAppSettings, updateAppSettings } from "../src/settings.js";
import type { RuntimeContext } from "../src/types.js";
import { AgentServiceError } from "../src/agent-service.js";

function createHarness(knownProviders: Record<string, Array<"chat" | "decision">>) {
  const db: DatabaseHandle = openDatabase(":memory:");
  const app: FastifyInstance = Fastify();
  const validateAutoReplyProviders = (input: { decisionProviderId?: string | null; draftProviderId?: string | null }) => {
    if (input.decisionProviderId) {
      const roles = knownProviders[input.decisionProviderId];
      if (!roles) throw new AgentServiceError("INVALID_ARGUMENT", `决策模型 (${input.decisionProviderId}) 不存在。`, 400, false);
      if (!roles.includes("decision") && !roles.includes("chat")) {
        throw new AgentServiceError("INVALID_ARGUMENT", "所选决策模型不具备判定能力。", 400, false);
      }
    }
    if (input.draftProviderId) {
      const roles = knownProviders[input.draftProviderId];
      if (!roles) throw new AgentServiceError("INVALID_ARGUMENT", `回复生成模型 (${input.draftProviderId}) 不存在。`, 400, false);
      if (!roles.includes("chat")) {
        throw new AgentServiceError("INVALID_ARGUMENT", "所选回复生成模型不支持文本生成。", 400, false);
      }
    }
  };
  const context = {
    db,
    masterKey: Buffer.alloc(32, 3),
    config: { dataDir: "." },
  } as unknown as RuntimeContext;
  registerSettingsRoutes(app, {
    context,
    log: app.log,
    agentService: { validateAutoReplyProviders } as unknown as NonNullable<RuntimeContext["agentService"]>,
  });
  return { app, db };
}

describe("PATCH /api/settings auto-reply deleted provider recovery", () => {
  const apps: Array<{ app: FastifyInstance; db: DatabaseHandle }> = [];

  afterEach(async () => {
    for (const entry of apps.splice(0)) {
      await entry.app.close();
      entry.db.close();
    }
  });

  it("allows disabling auto-reply, switching mode, and replacing deleted decision/draft models one field at a time", async () => {
    const knownProviders: Record<string, Array<"chat" | "decision">> = {
      "provider-decision": ["decision"],
      "provider-draft": ["chat"],
      "provider-replacement": ["chat", "decision"],
    };
    const harness = createHarness(knownProviders);
    apps.push(harness);

    // Save valid decision + draft picks first, then simulate deleting both providers.
    updateAppSettings(harness.db, {
      autoReply: {
        enabled: true,
        decisionProviderId: "provider-decision",
        draftProviderId: "provider-draft",
      },
    });
    delete knownProviders["provider-decision"];
    delete knownProviders["provider-draft"];

    // Toggling enabled off spreads the existing stale IDs; it must still succeed.
    const current = getAppSettings(harness.db).autoReply;
    const disableRes = await harness.app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { autoReply: { ...current, enabled: false } },
    });
    expect(disableRes.statusCode).toBe(200);
    expect(getAppSettings(harness.db).autoReply.enabled).toBe(false);

    // Repairing decisionProviderId alone must succeed even while draftProviderId is still stale.
    const fixDecisionRes = await harness.app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { autoReply: { ...getAppSettings(harness.db).autoReply, decisionProviderId: "provider-replacement" } },
    });
    expect(fixDecisionRes.statusCode).toBe(200);
    expect(getAppSettings(harness.db).autoReply.decisionProviderId).toBe("provider-replacement");

    // Resetting draftProviderId to null (follow default) must also succeed.
    const fixDraftRes = await harness.app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { autoReply: { ...getAppSettings(harness.db).autoReply, draftProviderId: null } },
    });
    expect(fixDraftRes.statusCode).toBe(200);
    expect(getAppSettings(harness.db).autoReply.draftProviderId).toBeNull();

    // Selecting a brand-new unknown provider ID is still rejected.
    const invalidRes = await harness.app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { autoReply: { ...getAppSettings(harness.db).autoReply, decisionProviderId: "provider-does-not-exist" } },
    });
    expect(invalidRes.statusCode).toBe(400);
  });
});
