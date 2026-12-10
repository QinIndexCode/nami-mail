import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentService } from "../src/agent-service.js";
import { EncryptedConversationStore } from "../src/agent/conversations.js";
import { AccountLifecycleStore } from "../src/agent/lifecycle.js";
import { applyAgentStoreSchema } from "../src/agent/schema.js";
import { AgentSourceEventOutbox } from "../src/agent/source-events.js";
import { openDatabase, type DatabaseHandle } from "../src/db.js";

function insertAccount(db: DatabaseHandle, id = "account-1"): void {
  db.prepare(`
    INSERT INTO accounts (
      id, email, provider, provider_name, encrypted_password,
      imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
      username_mode, status, created_at
    ) VALUES (?, ?, 'custom', 'Demo', 'encrypted', 'imap.example.test', 993, 1,
      'smtp.example.test', 465, 1, 'email', 'connected', ?)
  `).run(id, `${id}@example.test`, "2026-07-27T10:00:00.000Z");
}

function insertMessage(
  db: DatabaseHandle,
  accountId: string,
  id = "message-1",
  uid = 1,
  subject = "Quarterly project report",
  textBody = "The project report is ready. Please schedule the review for Friday.",
): void {
  db.prepare(`
    INSERT INTO messages (
      id, account_id, mailbox, uid, subject, from_name, from_address,
      sent_at, snippet, text_body, flags_json, has_attachments, size, created_at
    ) VALUES (
      ?, ?, 'INBOX', ?, ?, 'Ada', 'ada@example.test',
      '2026-07-27T10:00:00.000Z', 'Project report and review schedule',
      ?, '[]', 0, 0,
      '2026-07-27T10:00:00.000Z'
    )
  `).run(id, accountId, uid, subject, textBody);
}

function serviceFixture(db: DatabaseHandle, masterKey: Buffer): AgentService {
  const lifecycle = new AccountLifecycleStore(db, masterKey);
  const outbox = new AgentSourceEventOutbox(db, masterKey, lifecycle);
  return new AgentService({ db, masterKey, lifecycle, sourceEvents: outbox });
}

function providerFor(service: AgentService): string {
  return service.createProvider({
    label: "Local test",
    kind: "ollama",
    endpoint: "http://127.0.0.1:11434/v1",
    model: "test-model",
    timeoutMs: 30_000,
    allowCloudMailContent: false,
    makeDefault: true,
  }).id;
}

describe("Agent service mailbox scope", () => {
  let db: DatabaseHandle | undefined;
  let masterKey: Buffer | undefined;

  afterEach(async () => {
    masterKey?.fill(0);
    db?.close();
    db = undefined;
    masterKey = undefined;
  });

  it("folds a stored current_message scope into selected_account on conversation creation", async () => {
    db = openDatabase(":memory:");
    masterKey = randomBytes(32);
    insertAccount(db);
    insertMessage(db, "account-1");
    applyAgentStoreSchema(db, "2026-07-27T10:00:00.000Z");
    const service = serviceFixture(db, masterKey);
    const providerId = providerFor(service);
    const conversation = service.createConversation({
      providerId,
      scope: { mode: "current_message", accountIds: ["account-1"], messageIds: ["message-1"] },
    });
    expect(conversation.scope).toEqual({
      mode: "selected_account",
      accountIds: ["account-1"],
      messageIds: [],
    });
    await service.close();
  });

  it("folds current_message and current_thread stored scopes into selected_account on read", async () => {
    db = openDatabase(":memory:");
    masterKey = randomBytes(32);
    insertAccount(db);
    applyAgentStoreSchema(db, "2026-07-27T10:00:00.000Z");
    const service = serviceFixture(db, masterKey);
    const internals = service as unknown as {
      engine: {
        normalizeStoredScope: (value: unknown) => { mode: string; accountIds: string[]; messageIds: string[] };
      };
    };
    expect(internals.engine.normalizeStoredScope({
      mode: "current_message",
      accountIds: ["account-1"],
      messageIds: ["message-1"],
    })).toEqual({ mode: "selected_account", accountIds: ["account-1"], messageIds: [] });
    expect(internals.engine.normalizeStoredScope({
      mode: "current_thread",
      accountIds: ["account-1"],
      messageIds: ["message-1", "message-2"],
    })).toEqual({ mode: "selected_account", accountIds: ["account-1"], messageIds: [] });
    expect(internals.engine.normalizeStoredScope({
      mode: "all_accounts",
      accountIds: ["account-1"],
      messageIds: [],
    })).toEqual({ mode: "all_accounts", accountIds: ["account-1"], messageIds: [] });
    await service.close();
  });
});

describe("Agent service message references", () => {
  let db: DatabaseHandle | undefined;
  let masterKey: Buffer | undefined;

  afterEach(async () => {
    masterKey?.fill(0);
    db?.close();
    db = undefined;
    masterKey = undefined;
  });

  function streamChatCapture(service: AgentService, responses: readonly string[] = []) {
    const internals = service as unknown as {
      runtime: { streamChat: (input: { chat: { messages: Array<{ role: string; content: string }> } }) => AsyncIterable<unknown> };
    };
    const providerMessages: Array<Array<{ role: string; content: string }>> = [];
    vi.spyOn(internals.runtime, "streamChat").mockImplementation(async function* ({ chat }) {
      const response = responses[providerMessages.length];
      providerMessages.push(chat.messages);
      if (response) yield { type: "text_delta", delta: response };
      yield { type: "completed", reason: "stop" };
    });
    return { providerMessages };
  }

  async function runTurn(
    service: AgentService,
    conversationId: string,
    providerId: string,
    input: { content: string; quote?: string; references?: Array<{ id: string; subject?: string }> },
  ): Promise<void> {
    for await (const _event of service.streamMessage(conversationId, {
      ...input,
      providerId,
      mode: "chat",
      scope: service.getConversation(conversationId).scope,
    })) {
      // Exhaust the stream so the turn is fully persisted.
    }
  }

  it("injects referenced mail into the current turn ahead of the user content", async () => {
    db = openDatabase(":memory:");
    masterKey = randomBytes(32);
    insertAccount(db);
    insertMessage(db, "account-1");
    applyAgentStoreSchema(db, "2026-07-27T10:00:00.000Z");
    const service = serviceFixture(db, masterKey);
    const providerId = providerFor(service);
    const conversation = service.createConversation({
      providerId,
      scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
    });
    const { providerMessages } = streamChatCapture(service);

    await runTurn(service, conversation.id, providerId, {
      content: "What is the deadline in this report?",
      references: [{ id: "message-1", subject: "Quarterly project report" }],
    });

    const userTurn = providerMessages[0]?.find((message) => message.role === "user");
    expect(userTurn?.content).toContain("[REFERENCED MAIL 1]");
    expect(userTurn?.content).toContain("Subject: Quarterly project report");
    expect(userTurn?.content).toContain("From: Ada");
    expect(userTurn?.content).toContain("Date: 2026-07-27T10:00:00.000Z");
    expect(userTurn?.content).toContain("The project report is ready.");
    expect(userTurn?.content).toContain("[/REFERENCED MAIL]");
    // The block leads the turn; the user's own question still follows.
    expect(userTurn?.content.indexOf("[REFERENCED MAIL 1]")).toBeLessThan(userTurn?.content.indexOf("What is the deadline in this report?") ?? 0);
    // The reference survives persistence so a reload keeps the chips.
    const stored = service.getConversation(conversation.id).messages.find((message) => message.role === "user");
    expect(stored?.references).toEqual([{ id: "message-1", subject: "Quarterly project report" }]);
    await service.close();
  });

  it("skips references whose messages no longer exist instead of failing the turn", async () => {
    db = openDatabase(":memory:");
    masterKey = randomBytes(32);
    insertAccount(db);
    insertMessage(db, "account-1");
    applyAgentStoreSchema(db, "2026-07-27T10:00:00.000Z");
    const service = serviceFixture(db, masterKey);
    const providerId = providerFor(service);
    const conversation = service.createConversation({
      providerId,
      scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
    });
    const { providerMessages } = streamChatCapture(service);

    await runTurn(service, conversation.id, providerId, {
      content: "Read the missing mail.",
      references: [{ id: "message-deleted", subject: "Gone" }, { id: "message-1", subject: "Quarterly project report" }],
    });

    const userTurn = providerMessages[0]?.find((message) => message.role === "user");
    expect(userTurn?.content).toContain("[REFERENCED MAIL 1]");
    expect(userTurn?.content).not.toContain("Subject: Gone");
    expect(userTurn?.content).toContain("Subject: Quarterly project report");
    expect(userTurn?.content).toContain("Read the missing mail.");
    await service.close();
  });

  it("keeps references from earlier turns in the follow-up history", async () => {
    db = openDatabase(":memory:");
    masterKey = randomBytes(32);
    insertAccount(db);
    insertMessage(db, "account-1");
    applyAgentStoreSchema(db, "2026-07-27T10:00:00.000Z");
    const service = serviceFixture(db, masterKey);
    const providerId = providerFor(service);
    const conversation = service.createConversation({
      providerId,
      scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
    });
    const { providerMessages } = streamChatCapture(service);

    await runTurn(service, conversation.id, providerId, {
      content: "What is in this report?",
      references: [{ id: "message-1" }],
    });
    await runTurn(service, conversation.id, providerId, {
      content: "And when is the review?",
    });

    expect(providerMessages).toHaveLength(2);
    // The second provider request replays turn 1 with its reference block.
    const history = providerMessages[1]?.filter((message) => message.role === "user");
    expect(history).toHaveLength(2);
    const firstTurn = history?.[0];
    expect(firstTurn?.content).toContain("[REFERENCED MAIL 1]");
    expect(firstTurn?.content).toContain("Subject: Quarterly project report");
    expect(firstTurn?.content).toContain("What is in this report?");
    expect(firstTurn?.content).toContain("User follow-up question:");
    const secondTurn = history?.[1];
    expect(secondTurn?.content).toBe("And when is the review?");
    await service.close();
  });

  const cloudProvider = {
    label: "Test cloud provider",
    kind: "openai-compatible" as const,
    endpoint: "https://model.example.test/v1",
    model: "fixture-model",
    apiKey: "test-key",
    timeoutMs: 30_000,
    makeDefault: true,
  };

  it("keeps raw references and mail-derived replies out of cloud chat after consent is disabled", async () => {
    db = openDatabase(":memory:");
    masterKey = randomBytes(32);
    insertAccount(db);
    insertMessage(db, "account-1");
    applyAgentStoreSchema(db);
    const service = serviceFixture(db, masterKey);
    try {
      const configuration = { ...cloudProvider, allowCloudMailContent: true };
      const provider = service.createProvider(configuration);
      const conversation = service.createConversation({
        title: "Test history",
        providerId: provider.id,
        scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
      });
      const quote = "Quoted mail-derived answer";
      const { providerMessages } = streamChatCapture(service, [quote, "Second mail-derived answer", "Pure chat answer"]);

      await runTurn(service, conversation.id, provider.id, { content: "First question", references: [{ id: "message-1" }] });
      await runTurn(service, conversation.id, provider.id, { content: "Follow-up without a reference" });
      expect(JSON.stringify(providerMessages[1])).toContain(quote);
      expect(JSON.stringify(providerMessages[1])).toContain("The project report is ready.");

      service.updateProvider(provider.id, { ...configuration, allowCloudMailContent: false });
      await runTurn(service, conversation.id, provider.id, { content: "Pure chat question", quote, references: [{ id: "message-1" }] });
      await runTurn(service, conversation.id, provider.id, { content: "Pure chat follow-up" });
      const blockedRequests = JSON.stringify(providerMessages.slice(2));
      expect(blockedRequests).toContain("First question");
      expect(blockedRequests).toContain("Follow-up without a reference");
      expect(blockedRequests).toContain("Pure chat answer");
      expect(blockedRequests).toContain("Pure chat follow-up");
      expect(blockedRequests).not.toContain("Quarterly project report");
      expect(blockedRequests).not.toContain("The project report is ready.");
      expect(blockedRequests).not.toContain(quote);
      expect(blockedRequests).not.toContain("Second mail-derived answer");
      expect(service.getConversation(conversation.id).messages.some((message) => message.content === quote)).toBe(true);
    } finally {
      await service.close();
    }
  });

  it("skips current and historical references outside the conversation's account scope", async () => {
    db = openDatabase(":memory:");
    masterKey = randomBytes(32);
    insertAccount(db);
    insertAccount(db, "account-2");
    insertMessage(db, "account-1");
    insertMessage(db, "account-2", "message-2", 1, "Outside scope subject", "Outside scope body");
    applyAgentStoreSchema(db);
    const service = serviceFixture(db, masterKey);
    try {
      const provider = service.createProvider({ ...cloudProvider, allowCloudMailContent: true });
      const conversation = service.createConversation({
        providerId: provider.id,
        scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
      });
      const { providerMessages } = streamChatCapture(service);
      await runTurn(service, conversation.id, provider.id, { content: "Read these messages", references: [{ id: "message-2" }, { id: "message-1" }] });
      await runTurn(service, conversation.id, provider.id, { content: "Follow up" });
      expect(providerMessages).toHaveLength(2);
      for (const messages of providerMessages) {
        expect(JSON.stringify(messages)).toContain("The project report is ready.");
        expect(JSON.stringify(messages)).not.toContain("Outside scope");
      }
    } finally {
      await service.close();
    }
  });

  it("stops sending an open mail-derived turn if consent is revoked between model calls", async () => {
    db = openDatabase(":memory:");
    masterKey = randomBytes(32);
    insertAccount(db);
    insertMessage(db, "account-1");
    applyAgentStoreSchema(db);
    const service = serviceFixture(db, masterKey);
    try {
      const provider = service.createProvider({ ...cloudProvider, allowCloudMailContent: true });
      const conversation = service.createConversation({
        title: "Open mail turn",
        providerId: provider.id,
        scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
      });
      const internals = service as unknown as {
        rag: { search: () => Promise<unknown[]> };
        runtime: { streamChat: () => AsyncIterable<unknown> };
      };
      vi.spyOn(internals.rag, "search").mockResolvedValue([]);
      const dispatch = vi.spyOn(internals.runtime, "streamChat").mockImplementation(async function* () {
        yield { type: "tool_call", call: { id: "time-call", toolName: "time.now", input: {}, requestedAt: "2026-07-27T10:00:00.000Z" } };
        yield { type: "completed", reason: "stop" };
      });

      for await (const event of service.streamMessage(conversation.id, {
        content: "Read this report and tell me the time",
        mode: "agent",
        scope: conversation.scope,
        providerId: provider.id,
        references: [{ id: "message-1" }],
      })) {
        if (event.type === "tool" && event.activity.toolName === "time.now" && event.activity.state === "completed") {
          service.updateProvider(provider.id, { ...cloudProvider, allowCloudMailContent: false });
        }
      }

      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(service.getConversation(conversation.id).messages.at(-1)).toMatchObject({
        state: "error",
        error: { code: "PERMISSION_DENIED" },
      });
    } finally {
      await service.close();
    }
  });

  it("recognizes mail-derived replies stored before reference provenance was tracked", async () => {
    db = openDatabase(":memory:");
    masterKey = randomBytes(32);
    insertAccount(db);
    applyAgentStoreSchema(db);
    const service = serviceFixture(db, masterKey);
    try {
      const provider = service.createProvider({ ...cloudProvider, allowCloudMailContent: false });
      const conversation = service.createConversation({
        title: "Legacy history",
        providerId: provider.id,
        scope: { mode: "selected_account", accountIds: ["account-1"], messageIds: [] },
      });
      const lifecycle = new AccountLifecycleStore(db, masterKey);
      const store = new EncryptedConversationStore(db, lifecycle);
      const leases = [lifecycle.acquireLease("account-1")];
      const appendLegacy = (role: "user" | "assistant", content: string, referenceId?: string) => {
        store.append(conversation.id, leases, "turn", {
          type: "conversation-turn",
          mailContextIncluded: false,
          message: {
            id: content,
            role,
            content,
            state: "complete",
            createdAt: "2026-07-27T10:00:00.000Z",
            citations: [],
            toolActivities: [],
            ...(referenceId ? { references: [{ id: referenceId }] } : {}),
          },
        });
      };
      appendLegacy("user", "First plain legacy question");
      appendLegacy("assistant", "First plain legacy answer");
      appendLegacy("user", "Earlier reference", "message-no-longer-in-store");
      appendLegacy("assistant", "Legacy mail-derived answer");
      appendLegacy("user", "No direct reference on this turn");
      appendLegacy("assistant", "Legacy derived follow-up");

      const { providerMessages } = streamChatCapture(service);
      await runTurn(service, conversation.id, provider.id, { content: "Start pure chat" });
      const request = JSON.stringify(providerMessages[0]);
      expect(request).toContain("First plain legacy answer");
      expect(request).toContain("Start pure chat");
      expect(request).not.toContain("Legacy mail-derived answer");
      expect(request).not.toContain("Legacy derived follow-up");
    } finally {
      await service.close();
    }
  });
});
