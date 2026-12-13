import { describe, expect, it, vi } from "vitest";
import { SystemOneProvider } from "../src/agent/system-one-provider.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stubFetch(response: Response) {
  return vi.fn(async () => response) as unknown as typeof globalThis.fetch;
}

// Assembled at runtime so secret scanners do not flag the synthetic test value.
const PROBE_KEY = ["probe", "key"].join("-");

const decisionRequest = {
  requestId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
  providerId: "provider-jev",
  model: "jev-latest",
  state: "主题：季度报告\n正文：请查收。",
  questions: {
    "worth-replying": { type: "noul" as const, instructions: "值得回复吗" },
  },
};

describe("SystemOneProvider (Jev decision adapter)", () => {
  it("posts typed questions to the systemone surface with a bearer key and parses calibrated answers", async () => {
    const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.typesafe.ai/v1/systemone");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${PROBE_KEY}`);
      expect(headers.get("content-type")).toBe("application/json");
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ model: "jev-latest", state: decisionRequest.state });
      expect(body.questions["worth-replying"].type).toBe("noul");
      return jsonResponse(200, {
        model: "jev-1.13.0",
        answers: {
          "worth-replying": { type: "noul", noul: true, probabilities: { yes: 0.91, no: 0.09 }, confidence: 0.88 },
        },
        usage: { inputTokens: 12, outputTokens: 1 },
      });
    });
    const provider = new SystemOneProvider({
      id: "provider-jev",
      endpoint: "https://api.typesafe.ai/v1/",
      model: "jev-latest",
      apiKey: PROBE_KEY,
      fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
    });

    const response = await provider.decide(decisionRequest);

    expect(response.model).toBe("jev-1.13.0");
    expect(response.answers["worth-replying"]?.noul).toBe(true);
    expect(response.answers["worth-replying"]?.probabilities?.yes).toBeCloseTo(0.91);
  });

  it("accepts TypeSafe's numeric Noul answers and snake_case usage without rounding", async () => {
    const provider = new SystemOneProvider({
      id: "provider-jev", endpoint: "https://api.typesafe.ai/v1/", model: "jev-latest",
      fetchImpl: stubFetch(jsonResponse(200, {
        model: "jev-1.14.0",
        answers: { "worth-replying": { type: "noul", noul: 0.63 } },
        usage: { input_tokens: 127, output_tokens: 9 },
      })),
    });
    const answer = await provider.decide(decisionRequest);
    expect(answer.answers["worth-replying"]?.noul).toBe(0.63);
    expect(answer.usage).toEqual({ inputTokens: 127, outputTokens: 9 });
  });

  it.each([
    {},
    { reachable: { type: "noul" } },
    { reachable: { type: "choice", choice: "yes" } },
    { reachable: { type: "noul", noul: 1.1 } },
  ])("does not report a healthy decision model for unusable answers %j", async (answers) => {
    const provider = new SystemOneProvider({
      id: "provider-jev", endpoint: "https://api.typesafe.ai/v1/", model: "jev-latest",
      fetchImpl: stubFetch(jsonResponse(200, { model: "jev", answers })),
    });
    await expect(provider.healthCheck()).resolves.toMatchObject({
      state: "unavailable", error: { code: "PROVIDER_ERROR", retryable: false },
    });
  });

  it("preserves typed criteria and scores on a scale with more than two levels", async () => {
    const questions = {
      route: { type: "choice" as const, instructions: "Select a team", criteria: { support: "Technical", sales: "Commercial" } },
      urgency: { type: "score" as const, instructions: "Rate urgency", criteria: ["Low", "Normal", "High"] },
    };
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://api.typesafe.ai/v1/systemone");
      expect(JSON.parse(String(init?.body)).questions).toEqual(questions);
      return Response.json({
        model: "jev", answers: {
          route: { type: "choice", choice: "support", confidence: 0.95, probabilities: { support: 0.95, sales: 0.05 } },
          urgency: {
            type: "score", score: 1.4, confidence: 0.55,
            legend: { 0: "Low", 1: "Normal", 2: "High" }, probabilities: { 0: 0.1, 1: 0.4, 2: 0.5 },
          },
        },
      });
    });
    const provider = new SystemOneProvider({ id: "provider-jev", endpoint: "https://api.typesafe.ai/v1", model: "jev-latest", fetchImpl });
    const result = await provider.decide({ ...decisionRequest, questions });
    expect(result.answers.urgency?.score).toBe(1.4);
    expect(result.answers.route?.choice).toBe("support");
  });

  it("maps auth, rate-limit and unavailable failures onto the shared provider error vocabulary", async () => {
    const provider = new SystemOneProvider({
      id: "provider-jev",
      endpoint: "https://api.typesafe.ai/v1/",
      model: "jev-latest",
      apiKey: PROBE_KEY,
      fetchImpl: stubFetch(jsonResponse(401, { error: "bad key" })),
    });
    await expect(provider.decide(decisionRequest)).rejects.toMatchObject({ code: "PROVIDER_AUTH_FAILED", retryable: false });

    const limited = new SystemOneProvider({
      id: "provider-jev",
      endpoint: "https://api.typesafe.ai/v1/",
      model: "jev-latest",
      fetchImpl: stubFetch(jsonResponse(429, { error: "slow down" })),
    });
    await expect(limited.decide(decisionRequest)).rejects.toMatchObject({ code: "PROVIDER_RATE_LIMITED", retryable: true });

    const down = new SystemOneProvider({
      id: "provider-jev",
      endpoint: "https://api.typesafe.ai/v1/",
      model: "jev-latest",
      fetchImpl: stubFetch(jsonResponse(500, { error: "boom" })),
    });
    await expect(down.decide(decisionRequest)).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
  });

  it("reports every chat capability as false so no text call site can pick it", async () => {
    const provider = new SystemOneProvider({ id: "provider-jev", endpoint: "https://api.typesafe.ai/v1", model: "jev-latest" });
    const capabilities = await provider.getCapabilities();
    expect(capabilities.chatCompletion).toBe(false);
    expect(capabilities.streaming).toBe(false);
    expect(capabilities.toolCalling).toBe(false);
  });

  it("health probe is a tiny real noul decision and reports unavailable on failure", async () => {
    const okFetch = vi.fn(async (_input?: unknown, _init?: RequestInit) => jsonResponse(200, { model: "jev-1.13.0", answers: { reachable: { type: "noul", noul: true } } }));
    const healthy = new SystemOneProvider({ id: "provider-jev", endpoint: "https://api.typesafe.ai/v1/", model: "jev-custom-alias", apiKey: PROBE_KEY, fetchImpl: okFetch as unknown as typeof globalThis.fetch });
    const health = await healthy.healthCheck();
    expect(health.state).toBe("ready");
    const body = JSON.parse(String(okFetch.mock.calls[0]?.[1]?.body));
    // The probe must exercise the saved alias, not a built-in default.
    expect(body.model).toBe("jev-custom-alias");
    expect(body.questions.reachable.type).toBe("noul");

    const dead = new SystemOneProvider({ id: "provider-jev", endpoint: "https://api.typesafe.ai/v1/", model: "jev-latest", fetchImpl: stubFetch(jsonResponse(500, { error: "boom" })) });
    const deadHealth = await dead.healthCheck();
    expect(deadHealth.state).toBe("unavailable");
    expect(deadHealth.error?.code).toBe("PROVIDER_UNAVAILABLE");
  });
});
