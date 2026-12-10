import type * as FastifyModule from "fastify";
import { expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openDatabase } from "../src/db.js";
import { setServerLogger } from "../src/logging.js";

const records = vi.hoisted(() => [] as string[]);

// Keep the actual Fastify/Pino request hooks and production serializers. Only
// replace the destination so the test can inspect the generated JSON lines.
vi.mock("fastify", async (importOriginal) => {
  const actual = await importOriginal<typeof FastifyModule>();
  return {
    ...actual,
    default: (options: FastifyModule.FastifyServerOptions) => actual.default({
      ...options,
      logger: {
        ...(typeof options.logger === "object" ? options.logger : {}),
        level: "info",
        stream: { write: (line: string) => { records.push(line); } },
      },
    }),
  };
});

it("keeps authorization callback parameters out of incoming and error logs", async () => {
  const db = openDatabase(":memory:");
  const app = await buildApp({ db, masterKey: Buffer.alloc(32, 1) });
  try {
    setServerLogger(app.log);
    app.addHook("onRequest", async (request) => {
      if (request.headers["x-test-error"]) throw new Error("Synthetic handler failure");
    });
    const query = "?code=synthetic-code-to-hide&state=synthetic-state-to-hide&client_id=synthetic-client-to-hide";
    const callbacks = ["/auth/callback", "/api/oauth/google/callback", "/api/oauth/microsoft/callback"];
    for (const url of callbacks) await app.inject({ method: "GET", url: `${url}${query}` });
    await app.inject({ method: "GET", url: `/auth/callback${query}`, headers: { "x-test-error": "1" } });
    const health = await app.inject({ method: "GET", url: "/api/health?marker=normal-query" });
    expect(health.statusCode).toBe(200);

    const json = records.map((record) => JSON.parse(record) as {
      msg: string; url?: string; req?: { method: string; url: string; host: string };
    });
    const incoming = json.filter((record) => record.msg === "incoming request").map((record) => record.req);
    expect(incoming).toEqual([...callbacks, callbacks[0], "/api/health?marker=normal-query"].map((url) =>
      expect.objectContaining({ method: "GET", url, host: "localhost:80" }),
    ));
    expect(json).toContainEqual(expect.objectContaining({ msg: "Unhandled local API error", url: "/auth/callback" }));
    expect(records.join("")).not.toMatch(/synthetic-(?:code|state|client)-to-hide/u);
  } finally {
    setServerLogger(undefined);
    await app.close();
    db.close();
  }
});
