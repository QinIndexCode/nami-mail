import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import { it, vi } from "vitest";
import type { ProviderChatRequest } from "@nami/agent-contracts";
import { AgentService } from "../src/agent-service.js";
import { agentT } from "../src/agent/agent-messages.js";
import { estimateMessagesTokens } from "../src/agent/context-budget.js";
import type { MailApplicationContext, MailApplicationService, MailListQuery } from "../src/agent/mail-application-service.js";
import { AccountLifecycleStore } from "../src/agent/lifecycle.js";
import { EncryptedAgentMemoryStore } from "../src/agent/memory.js";
import { applyAgentStoreSchema } from "../src/agent/schema.js";
import { AgentSourceEventOutbox } from "../src/agent/source-events.js";
import { openDatabase, type DatabaseHandle } from "../src/db.js";
import { registerAgentRoutes } from "../src/routes/agent.js";

const timestamp = "2026-07-27T12:00:00.000Z";

function insertAccount(db: DatabaseHandle): void {
  db.prepare(`
    INSERT INTO accounts (
      id, email, provider, provider_name, encrypted_password,
      imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
      username_mode, status, created_at
    ) VALUES (?, ?, 'custom', 'Demo', 'encrypted', 'imap.example.test', 993, 1,
      'smtp.example.test', 465, 1, 'email', 'connected', ?)
  `).run("account-1", "account-1@example.test", timestamp);
}

function fakeMailApplication(): MailApplicationService {
  return {
    listAccounts: vi.fn(async () => []),
    listFolders: vi.fn(async () => []),
    listMessages: vi.fn(async (_context: MailApplicationContext, _query: MailListQuery) => ({
      items: [{
        id: "message-1",
        accountId: "account-1",
        mailbox: "INBOX",
        threadId: "thread-1",
        subject: "Project status",
        from: { name: "Sender", address: "sender@example.test" },
        sentAt: timestamp,
        snippet: "Project status preview",
        flags: [],
        hasAttachments: false,
      }],
    })),
    getMessage: vi.fn(async () => undefined),
    getThread: vi.fn(async () => []),
    listAttachments: vi.fn(async () => []),
    syncAccount: vi.fn(async () => ({ synced: 0, failedFolders: 0 })),
    createDraft: vi.fn(async () => ({ id: "<draft-1@example.test>", accountId: "account-1", subject: "Draft", recipients: [], updatedAt: timestamp })),
    updateDraft: vi.fn(async () => ({ id: "<draft-1@example.test>", accountId: "account-1", subject: "Draft", recipients: [], updatedAt: timestamp })),
    deleteDraft: vi.fn(async () => undefined),
    updateMessageFlags: vi.fn(async () => undefined),
    moveMessage: vi.fn(async () => undefined),
    searchMessages: vi.fn(async () => ({ items: [], total: 0, truncated: false, searchedFrom: null, newestLocalAt: null })),
    deleteAccount: vi.fn(async () => undefined),
    prepareSubmission: vi.fn(async () => ({ submissionId: "submission-1", idempotencyKey: "key-1", accountId: "account-1", status: "pending" as const })),
    submitPreparedMail: vi.fn(async () => ({ submissionId: "submission-1", idempotencyKey: "key-1", accountId: "account-1", status: "pending" as const })),
  };
}

function fixture() {
  const db = openDatabase(":memory:");
  const masterKey = randomBytes(32);
  insertAccount(db);
  applyAgentStoreSchema(db, timestamp);
  const lifecycle = new AccountLifecycleStore(db, masterKey);
  const sourceEvents = new AgentSourceEventOutbox(db, masterKey, lifecycle);
  const service = new AgentService({
    db,
    masterKey,
    lifecycle,
    sourceEvents,
    mailApplication: fakeMailApplication(),
  });
  const provider = service.createProvider({
    label: "Local test provider",
    kind: "ollama",
    endpoint: "http://127.0.0.1:11434/v1",
    model: "test-model",
    timeoutMs: 30_000,
    allowCloudMailContent: false,
    makeDefault: true,
    // A realistic window: tool parameter schemas now count against the
    // context budget (R06b), and the built-in tool set alone would otherwise
    // shrink the message budget below this test's 14-message history slice.
    contextWindowTokens: 131_072,
  });
  const conversation = service.createConversation({
    providerId: provider.id,
    scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
  });
  return { db, masterKey, service, provider, conversation };
}

function internalRuntime(service: AgentService) {
  return service as unknown as {
    rag: { search: (...arguments_: unknown[]) => Promise<unknown[]> };
    runtime: { streamChat: (input: { requestId: string; chat: ProviderChatRequest }) => AsyncIterable<unknown> };
  };
}

async function closeFixture(value: ReturnType<typeof fixture>): Promise<void> {
  await value.service.close();
  value.masterKey.fill(0);
  value.db.close();
}

it("keeps the provider conversation user-led even after a long history", async () => {
  const value = fixture();
  try {
    const internals = internalRuntime(value.service);
    vi.spyOn(internals.rag, "search").mockResolvedValue([]);
    const providerRequests: ProviderChatRequest[] = [];
    vi.spyOn(internals.runtime, "streamChat").mockImplementation(async function* (request: { requestId: string; chat: ProviderChatRequest }) {
      providerRequests.push(request.chat);
      yield { type: "text_delta", delta: "ok" };
      yield { type: "completed", reason: "stop" };
    });

    // Eight user turns produce 16 stored user/assistant messages. The last-14
    // slice alone would then start with an assistant turn, which the native
    // Anthropic/Gemini APIs reject as the first message.
    for (let index = 0; index < 8; index += 1) {
      for await (const _event of value.service.streamMessage(value.conversation.id, {
        content: `Question ${index + 1}`,
        providerId: value.provider.id,
        mode: "agent",
        scope: value.conversation.scope,
        context: {},
      })) {
        // Drain the stream.
      }
    }

    assert.equal(providerRequests.length, 8);
    const lastRequest = providerRequests[7]!;
    const contentMessages = lastRequest.messages.filter((message) => message.role !== "system");
    // 15 stored messages sliced to 14, minus the dropped leading assistant turn.
    assert.equal(contentMessages.length, 13);
    assert.equal(contentMessages[0]!.role, "user");
    assert.equal(contentMessages.at(-1)!.role, "user");
    for (let index = 0; index < contentMessages.length; index += 1) {
      assert.equal(contentMessages[index]!.role, index % 2 === 0 ? "user" : "assistant");
    }
  } finally {
    await closeFixture(value);
  }
});

/**
 * R06 hard budget: after compression the engine must validate the FULL
 * request (messages + tool definitions + output reserve) against the window
 * and refuse to send an over-limit request. The legitimate error is the
 * conversation itself not fitting; an over-budget *tool set* is degraded by
 * priority instead (covered further below).
 */
function smallWindowFixture() {
    const db = openDatabase(":memory:");
    const masterKey = randomBytes(32);
    insertAccount(db);
    applyAgentStoreSchema(db, timestamp);
    const lifecycle = new AccountLifecycleStore(db, masterKey);
    const sourceEvents = new AgentSourceEventOutbox(db, masterKey, lifecycle);
    const service = new AgentService({
      db,
      masterKey,
      lifecycle,
      sourceEvents,
      mailApplication: fakeMailApplication(),
    });
    // A window so small that the built-in tool schemas alone blow past it.
    const provider = service.createProvider({
      label: "Tiny window provider",
      kind: "ollama",
      endpoint: "http://127.0.0.1:11434/v1",
      model: "test-model",
      timeoutMs: 30_000,
      allowCloudMailContent: false,
      makeDefault: true,
      contextWindowTokens: 1_000,
      maxOutputTokens: 256,
    });
    const conversation = service.createConversation({
      providerId: provider.id,
      scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
    });
    return { db, masterKey, service, provider, conversation };
}

it("refuses to send when the conversation itself exceeds the window", async () => {
    const value = smallWindowFixture();
    try {
      const internals = internalRuntime(value.service);
      vi.spyOn(internals.rag, "search").mockResolvedValue([]);
      let providerRequests = 0;
      vi.spyOn(internals.runtime, "streamChat").mockImplementation(async function* () {
        providerRequests += 1;
        yield { type: "text_delta", delta: "ok" };
        yield { type: "completed", reason: "stop" };
      });

      const errors: Array<{ code?: string; message?: string }> = [];
      for await (const event of value.service.streamMessage(value.conversation.id, {
        content: "列出邮件",
        providerId: value.provider.id,
        mode: "agent",
        scope: value.conversation.scope,
        context: {},
      })) {
        if (event.type === "error") {
          const error = (event as unknown as { error: { code?: string; message?: string } }).error;
          errors.push(error);
        }
      }

      // The provider was never called for the agent turn: the budget gate
      // ends the run before any request is built.
      assert.equal(providerRequests, 0);
      assert.equal(errors.length, 1);
      assert.equal(errors[0]!.code, "CONTEXT_TOO_LARGE");
      const persisted = value.service.getConversation(value.conversation.id).messages.at(-1);
      assert.equal(persisted?.state, "error");
      assert.equal(persisted?.error?.code, "CONTEXT_TOO_LARGE");
    } finally {
      await closeFixture(value);
    }
});

it("compacts older turns before the first budget gate rejects the request", async () => {
  const value = fixture();
  try {
    const contextWindowTokens = 8_192;
    const maxOutputTokens = 2_048;
    const provider = value.service.createProvider({
      label: "Smaller local model",
      kind: "ollama",
      endpoint: "http://127.0.0.1:11435/v1",
      model: "test-model",
      timeoutMs: 30_000,
      allowCloudMailContent: false,
      contextWindowTokens,
      maxOutputTokens,
    });
    const requests: ProviderChatRequest[] = [];
    vi.spyOn(internalRuntime(value.service).runtime, "streamChat").mockImplementation(async function* ({ chat }) {
      requests.push(chat);
      yield { type: "text_delta", delta: "ok" };
      yield { type: "completed", reason: "stop" };
    });

    const currentQuestion = `${"补充".repeat(900)}请总结`;
    for (const content of ["资料".repeat(1_000), "记录".repeat(1_000), currentQuestion]) {
      for await (const event of value.service.streamMessage(value.conversation.id, {
        content,
        providerId: provider.id,
        mode: "chat",
        scope: value.conversation.scope,
      })) {
        assert.notEqual(event.type, "error");
      }
    }

    assert.equal(requests.length, 3);
    const latest = requests.at(-1)!;
    assert.equal(latest.messages.at(-1)?.content, currentQuestion);
    assert.ok(latest.messages.some((message) => message.role === "system" && String(message.content).includes("Earlier-turns summary")));
    assert.ok(estimateMessagesTokens(latest.messages, latest.tools) + maxOutputTokens <= contextWindowTokens);
    assert.equal(value.service.getConversation(value.conversation.id).messages.at(-1)?.content, "ok");
  } finally {
    await closeFixture(value);
  }
});

it.each([
  { mode: "agent" as const, content: "预算" },
  { mode: "chat" as const, content: "预算".repeat(160) },
])("keeps the input and output reserve inside a small window in $mode mode", async ({ mode, content }) => {
  const value = fixture();
  try {
    const config = {
      label: "Small-window model",
      kind: "ollama" as const,
      endpoint: "http://127.0.0.1:11435/v1",
      model: "test-model",
      timeoutMs: 30_000,
      allowCloudMailContent: false,
      contextWindowTokens: 2_000,
      maxOutputTokens: 1_000,
    };
    const provider = value.service.createProvider(config);
    const internals = internalRuntime(value.service);
    vi.spyOn(internals.rag, "search").mockResolvedValue([]);
    const requests: ProviderChatRequest[] = [];
    vi.spyOn(internals.runtime, "streamChat").mockImplementation(async function* ({ chat }) {
      requests.push(chat);
      yield { type: "text_delta", delta: "ok" };
      yield { type: "completed", reason: "stop" };
    });
    const send = async () => {
      const conversation = value.service.createConversation({ providerId: provider.id, title: "Budget", scope: value.conversation.scope });
      for await (const _event of value.service.streamMessage(conversation.id, {
        content, providerId: provider.id, mode, scope: conversation.scope,
      })) {
        // Drain so the assistant turn is persisted.
      }
      return value.service.getConversation(conversation.id).messages.at(-1);
    };

    assert.equal((await send())?.content, "ok");
    assert.equal(requests.length, 1);
    const inputTokens = estimateMessagesTokens(requests[0]!.messages, requests[0]!.tools);
    assert.ok(inputTokens <= 1_000 && inputTokens > 744);

    value.service.updateProvider(provider.id, { ...config, contextWindowTokens: 1_000, maxOutputTokens: 256 });
    const rejected = await send();
    assert.equal(requests.length, 1);
    assert.equal(rejected?.state, "error");
    assert.equal(rejected?.error?.code, "CONTEXT_TOO_LARGE");
  } finally {
    await closeFixture(value);
  }
});

it("retains omitted budget overrides and restores the defaults with null", async () => {
  const value = fixture();
  const app = Fastify({ logger: false });
  registerAgentRoutes(app, {
    context: { db: value.db, masterKey: value.masterKey },
    agentService: value.service,
    memoryStore: new EncryptedAgentMemoryStore(value.db, value.masterKey),
  });
  try {
    const config = {
      label: "Existing model",
      kind: "ollama",
      endpoint: "http://127.0.0.1:11435/v1",
      model: "test-model",
      timeoutMs: 30_000,
      allowCloudMailContent: false,
    };
    const create = await app.inject({
      method: "POST",
      url: "/api/agent/providers",
      payload: { ...config, contextWindowTokens: 8_192, maxOutputTokens: 2_048 },
    });
    assert.equal(create.statusCode, 201);
    const providerId = create.json().id as string;
    const patch = async (fields: { contextWindowTokens?: null; maxOutputTokens?: null }) => {
      const response = await app.inject({ method: "PATCH", url: `/api/agent/providers/${providerId}`, payload: { ...config, ...fields } });
      assert.equal(response.statusCode, 200);
      return response.json();
    };

    const kept = await patch({});
    assert.equal(kept.contextWindowTokens, 8_192);
    assert.equal(kept.maxOutputTokens, 2_048);
    const resetWindow = await patch({ contextWindowTokens: null });
    assert.equal(resetWindow.contextWindowTokens, undefined);
    assert.equal(resetWindow.maxOutputTokens, 2_048);
    await patch({ maxOutputTokens: null });

    const listed = await app.inject({ method: "GET", url: "/api/agent/providers" });
    assert.equal(listed.statusCode, 200);
    const persisted = listed.json().items.find((item: { id: string }) => item.id === providerId);
    assert.ok(persisted);
    assert.equal(persisted.contextWindowTokens, undefined);
    assert.equal(persisted.maxOutputTokens, undefined);
  } finally {
    await app.close();
    await closeFixture(value);
  }
});

it("exposes configured windows through capabilities and falls back to the transport default", async () => {
  const value = fixture();
  try {
    const providerService = (value.service as unknown as {
      providerService: {
        get(id: string): unknown;
        capabilitiesFor(configuration: unknown): Promise<{ contextWindow: number; maxOutputTokens?: number } | undefined>;
      };
    }).providerService;

    const configured = await providerService.capabilitiesFor(providerService.get(value.provider.id));
    assert.equal(configured?.contextWindow, 131_072);

    // No window configured: the adapter's own kind default (openai-compatible
    // and ollama = 32_768) is what the capability layer reports. If adapterFor
    // forced a repository default, this would read 8_192 and the "capability"
    // branch of resolveContextBudget would be unreachable.
    const unconfigured = value.service.createProvider({
      label: "Capability provider",
      kind: "ollama",
      endpoint: "http://127.0.0.1:11435/v1",
      model: "llama3.2",
      timeoutMs: 30_000,
      allowCloudMailContent: false,
    });
    assert.equal(unconfigured.contextWindowTokens, undefined);
    assert.equal(unconfigured.maxOutputTokens, undefined);
    const capability = await providerService.capabilitiesFor(providerService.get(unconfigured.id));
    assert.equal(capability?.contextWindow, 32_768);
  } finally {
    await closeFixture(value);
  }
});

it("still completes a normal run on the same small window in chat mode (no tools)", async () => {
    // The gate must only fire when the request is genuinely over budget:
    // chat mode carries no tool schemas and a short message fits.
    const value = smallWindowFixture();
    try {
      const internals = internalRuntime(value.service);
      vi.spyOn(internals.rag, "search").mockResolvedValue([]);
      let providerRequests = 0;
      vi.spyOn(internals.runtime, "streamChat").mockImplementation(async function* () {
        providerRequests += 1;
        yield { type: "text_delta", delta: "ok" };
        yield { type: "completed", reason: "stop" };
      });

      let completed = false;
      for await (const event of value.service.streamMessage(value.conversation.id, {
        content: "你好",
        providerId: value.provider.id,
        mode: "chat",
        scope: value.conversation.scope,
        context: {},
      })) {
        if (event.type === "completed" && event.reason === "stop") completed = true;
      }

      assert.equal(providerRequests, 1);
      assert.equal(completed, true);
    } finally {
      await closeFixture(value);
    }
});

it("keeps tool guidance in one section and puts volatile blocks last", async () => {
  const value = fixture();
  try {
    const chats = captureRuntime(value.service);
    await runAgentTurn(value.service, value.conversation, value.provider.id, "en-US");
    const system = chats[0]!.messages[0]!.content;
    assert.equal(typeof system, "string");
    const text = system as string;
    assert.equal((text.match(/## Tool strategy/g) ?? []).length, 1);
    assert.ok(!text.includes("## Tool usage guidelines"));
    assert.ok(!text.includes("## Empty mailbox handling"));
    // Volatile content must trail the stable instructions for provider caching.
    assert.ok(text.indexOf("## Tool strategy") < text.indexOf("## Available tools"));
    assert.ok(text.indexOf("## Available tools") < text.indexOf("Approximate current local date"));
  } finally {
    await closeFixture(value);
  }
});

type ConversationHandle = {
  id: string;
  scope: Parameters<AgentService["streamMessage"]>[1]["scope"];
};

/**
 * P0-3: the tool set is degraded by priority, never failed. These tests use
 * the real built-in descriptors: the first turn on a large window measures
 * the actual prompt and tool costs, then the follow-up providers are sized
 * from those measurements so the fixture stays stable when tool schemas
 * change.
 */
function captureRuntime(service: AgentService): ProviderChatRequest[] {
  const internals = internalRuntime(service);
  vi.spyOn(internals.rag, "search").mockResolvedValue([]);
  const chats: ProviderChatRequest[] = [];
  vi.spyOn(internals.runtime, "streamChat").mockImplementation(async function* (request: { requestId: string; chat: ProviderChatRequest }) {
    chats.push(request.chat);
    yield { type: "text_delta", delta: "ok" };
    yield { type: "completed", reason: "stop" };
  });
  return chats;
}

async function runAgentTurn(
  service: AgentService,
  conversation: ConversationHandle,
  providerId: string,
  locale: "en-US" | "zh-CN",
): Promise<{ statuses: string[]; completed: boolean; activities: Array<{ state?: string; error?: { code?: string } }>; errors: Array<{ code?: string; message?: string }> }> {
  const statuses: string[] = [];
  const activities: Array<{ state?: string; error?: { code?: string } }> = [];
  const errors: Array<{ code?: string; message?: string }> = [];
  let completed = false;
  for await (const event of service.streamMessage(conversation.id, {
    content: "列出邮件",
    providerId,
    mode: "agent",
    scope: conversation.scope,
    context: {},
  }, undefined, locale)) {
    if (event.type === "status") statuses.push(event.message ?? "");
    if (event.type === "tool") activities.push(event.activity);
    if (event.type === "error") errors.push(event.error as { code?: string; message?: string });
    if (event.type === "completed" && event.reason === "stop") completed = true;
  }
  return { statuses, completed, activities, errors };
}

it("degrades the tool set by priority instead of failing when the schemas exceed the window", async () => {
  const value = fixture();
  try {
    const chats = captureRuntime(value.service);
    await runAgentTurn(value.service, value.conversation, value.provider.id, "en-US");
    const fullChat = chats[0]!;
    const fullNames = fullChat.tools.map((tool) => tool.name);
    assert.ok(fullNames.length > 1, "the fixture must exercise a multi-tool set");
    const messagesTokens = estimateMessagesTokens(fullChat.messages);
    const toolsTokens = estimateMessagesTokens([], fullChat.tools);

    // A window where the messages fit but only about half of the tool
    // definitions do.
    const provider = value.service.createProvider({
      label: "Degraded provider",
      kind: "ollama",
      endpoint: "http://127.0.0.1:11435/v1",
      model: "test-model",
      timeoutMs: 30_000,
      allowCloudMailContent: false,
      contextWindowTokens: messagesTokens + Math.floor(toolsTokens * 0.5) + 1_024,
      maxOutputTokens: 1_024,
    });
    const conversation = value.service.createConversation({
      providerId: provider.id,
      scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
    });
    const result = await runAgentTurn(value.service, conversation, provider.id, "en-US");

    const degradedChat = chats.at(-1)!;
    const keptNames = degradedChat.tools.map((tool) => tool.name);
    assert.ok(keptNames.length > 0, "at least the highest-priority tools must survive");
    assert.ok(keptNames.length < fullNames.length, "the oversized set must be trimmed");
    assert.equal(degradedChat.allowToolCalls, true);
    assert.equal(result.completed, true);
    assert.equal(
      result.statuses.filter((message) => message === agentT("en-US", "status.tools_budget_degraded", {
        kept: keptNames.length,
        total: fullNames.length,
      })).length,
      1,
    );

    // The prompt's tool list and the provider's definitions must agree.
    const system = degradedChat.messages[0]!.content;
    assert.equal(typeof system, "string");
    const lines = (system as string).split("\n");
    const heading = lines.indexOf("## Available tools");
    assert.ok(heading >= 0);
    assert.equal(lines[heading + 2], `- ${keptNames.join(", ")}`);
  } finally {
    await closeFixture(value);
  }
});

it("sends no tools when even one tool cannot fit and still completes", async () => {
  const value = fixture();
  try {
    const chats = captureRuntime(value.service);
    await runAgentTurn(value.service, value.conversation, value.provider.id, "en-US");
    const fullChat = chats[0]!;
    const fullNames = fullChat.tools.map((tool) => tool.name);
    assert.ok(fullNames.length > 0);

    // Rebuild the measured prompt as it would look with no tools at all, so
    // the window can be placed exactly ten tokens above it: the conversation
    // fits, yet there is no room for a single tool definition.
    const system = fullChat.messages[0]!.content as string;
    const namesLine = `- ${fullNames.join(", ")}`;
    const placeholderLine = `- ${agentT("en-US", "permission.available_tools_empty")}`;
    const baseSystem = system.split("\n")
      .map((line) => line === namesLine ? placeholderLine : line)
      .join("\n");
    const baseMessages = [{ ...fullChat.messages[0]!, content: baseSystem }, ...fullChat.messages.slice(1)];
    const baseTokens = estimateMessagesTokens(baseMessages);

    const maxOutputTokens = 1_024;
    const provider = value.service.createProvider({
      label: "No-tool provider",
      kind: "ollama",
      endpoint: "http://127.0.0.1:11435/v1",
      model: "test-model",
      timeoutMs: 30_000,
      allowCloudMailContent: false,
      contextWindowTokens: baseTokens + 10 + maxOutputTokens,
      maxOutputTokens,
    });
    const conversation = value.service.createConversation({
      providerId: provider.id,
      scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
    });
    const result = await runAgentTurn(value.service, conversation, provider.id, "en-US");

    const chat = chats.at(-1)!;
    assert.equal(chat.tools.length, 0);
    assert.equal(chat.allowToolCalls, false);
    assert.equal(result.completed, true);
    assert.equal(
      result.statuses.filter((message) => message === agentT("en-US", "status.tools_budget_degraded", {
        kept: 0,
        total: fullNames.length,
      })).length,
      1,
    );
    const lines = (chat.messages[0]!.content as string).split("\n");
    const heading = lines.indexOf("## Available tools");
    assert.equal(lines[heading + 2], placeholderLine);
  } finally {
    await closeFixture(value);
  }
});

it("refuses a tool the budget degraded away, even though visibility allowed it", async () => {
  const value = fixture();
  try {
    const internals = internalRuntime(value.service);
    vi.spyOn(internals.rag, "search").mockResolvedValue([]);
    const chats: ProviderChatRequest[] = [];
    const streamChat = vi.spyOn(internals.runtime, "streamChat");
    const plainTurn = async function* (request: { requestId: string; chat: ProviderChatRequest }) {
      chats.push(request.chat);
      yield { type: "text_delta", delta: "ok" };
      yield { type: "completed", reason: "stop" };
    };
    streamChat.mockImplementation(plainTurn);

    // Measure the real prompt and tool costs on a wide window.
    await runAgentTurn(value.service, value.conversation, value.provider.id, "en-US");
    const fullChat = chats[0]!;
    const fullNames = fullChat.tools.map((tool) => tool.name);
    const messagesTokens = estimateMessagesTokens(fullChat.messages);
    const toolsTokens = estimateMessagesTokens([], fullChat.tools);

    const provider = value.service.createProvider({
      label: "Degraded provider",
      kind: "ollama",
      endpoint: "http://127.0.0.1:11435/v1",
      model: "test-model",
      timeoutMs: 30_000,
      allowCloudMailContent: false,
      contextWindowTokens: messagesTokens + Math.floor(toolsTokens * 0.5) + 1_024,
      maxOutputTokens: 1_024,
    });
    const conversation = value.service.createConversation({
      providerId: provider.id,
      scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
    });

    // The model "hallucinates" a tool that is visible to the turn's privacy
    // and access filters but was removed by the context budget. It must be
    // denied by the runtime, not executed against the real registry.
    let droppedName = "";
    streamChat.mockImplementation(async function* (request: { requestId: string; chat: ProviderChatRequest }) {
      chats.push(request.chat);
      if (!droppedName) {
        const kept = new Set(request.chat.tools.map((tool) => tool.name));
        droppedName = fullNames.find((name) => !kept.has(name)) ?? "";
        yield {
          type: "tool_call",
          call: { id: "call-dropped", toolName: droppedName, input: {}, requestedAt: timestamp },
        };
        yield { type: "completed", reason: "stop" };
        return;
      }
      yield { type: "text_delta", delta: "ok" };
      yield { type: "completed", reason: "stop" };
    });

    const result = await runAgentTurn(value.service, conversation, provider.id, "en-US");
    assert.notEqual(droppedName, "", "the budget must have removed at least one visible tool");
    assert.ok(result.activities.some((activity) =>
      activity.state === "failed" && activity.error?.code === "PERMISSION_DENIED"));

    // The metadata-only evidence survives the reload and reaches exactly the
    // next turn's prompt (revoke/authorization gating is covered in
    // agent-tool-evidence.test.ts).
    const persisted = value.service.getConversation(conversation.id).messages.find((message) => message.role === "assistant");
    assert.ok(persisted?.toolEvidence?.entries.some((entry) => entry.tool === droppedName && entry.state === "failed"));

    await runAgentTurn(value.service, conversation, provider.id, "en-US");
    assert.ok(chats.at(-1)!.messages.some((message) =>
      typeof message.content === "string" && message.content.includes("Previous-turn tool evidence")));
  } finally {
    await closeFixture(value);
  }
});
