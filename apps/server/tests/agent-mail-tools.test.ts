import { describe, expect, it, vi } from "vitest";
import { externalMessagesBatchGetOutputSchema, externalReadMailContracts, type CallerContext, type ExternalMessagesBatchGetOutput } from "@nami/agent-contracts";
import { createToolRegistry, type AgentToolExecutionContext } from "@nami/agent-core";
import type { MailApplicationService, MailMessageView } from "../src/agent/mail-application-service.js";
import { createMailTools } from "../src/agent/mail-tools.js";
import { estimateTokens, shrinkToolOutput } from "../src/agent/context-budget.js";

const timestamp = "2026-07-27T12:00:00.000Z";

function caller(): CallerContext {
  return {
    callerId: "test-user",
    kind: "test" as const,
    entryPoint: "test" as const,
    accessLevel: "full-access" as const,
    scopes: ["read:accounts", "read:folders", "read:messages", "read:attachments", "write:drafts"],
    accountScope: { mode: "selected" as const, accountIds: ["account-1"] },
    interactive: true,
    canRequestConfirmation: true,
  };
}

function context(
  accountIds: readonly string[] = ["account-1"],
  allowedMessageIds?: readonly string[],
): AgentToolExecutionContext {
  return {
    requestId: "9d65af5e-b4d2-4b31-9131-f1e3c3b93d20",
    caller: caller(),
    accountIds,
    ...(allowedMessageIds === undefined ? {} : { allowedMessageIds }),
  };
}

function call(toolName: string, input: unknown) {
  return {
    id: "call-1",
    toolName,
    input,
    requestedAt: timestamp,
  };
}

function mailMessage(id: string, accountId = "account-1", subject = "Private subject") {
  return {
    id,
    accountId,
    mailbox: "INBOX",
    threadId: "thread-1",
    subject,
    from: { name: "Sender", address: "sender@example.test" },
    sentAt: timestamp,
    snippet: "Preview text",
    flags: ["\\Seen"],
    hasAttachments: false,
  };
}

function mailDetail(id: string, accountId = "account-1", subject = "Private subject") {
  return {
    ...mailMessage(id, accountId, subject),
    to: [{ name: "Recipient", address: "recipient@example.test" }],
    cc: [],
    textBody: "PRIVATE_MESSAGE_BODY",
    htmlBody: "<p>PRIVATE_MESSAGE_HTML</p>",
    citations: [],
  };
}

function fakeMailApplication() {
  // R14: every mock is typed with its MailApplicationService method signature,
  // so mockResolvedValue in the tests accepts the REAL result shapes instead
  // of the narrowed type of whatever the default implementation returns.
  const listAccounts = vi.fn<MailApplicationService["listAccounts"]>(async () => []);
  const listFolders = vi.fn<MailApplicationService["listFolders"]>(async () => []);
  const listMessages = vi.fn<MailApplicationService["listMessages"]>(async () => ({ items: [] }));
  const searchMessages = vi.fn<MailApplicationService["searchMessages"]>(async () => ({
    items: [],
    total: 0,
    truncated: false,
    searchedFrom: null,
    newestLocalAt: null,
  }));
  const getMessage = vi.fn<MailApplicationService["getMessage"]>(async () => undefined);
  const getThread = vi.fn<MailApplicationService["getThread"]>(async () => []);
  const listAttachments = vi.fn<MailApplicationService["listAttachments"]>(async () => []);
  const syncAccount = vi.fn<MailApplicationService["syncAccount"]>(async () => ({ synced: 0, failedFolders: 0 }));
  const createDraft = vi.fn<MailApplicationService["createDraft"]>(async () => ({
    id: "<draft-1@example.test>",
    accountId: "account-1",
    subject: "Draft subject",
    recipients: [{ name: "Recipient", address: "recipient@example.test" }],
    updatedAt: timestamp,
  }));
  const updateDraft = vi.fn<MailApplicationService["updateDraft"]>(async () => ({
    id: "<draft-1@example.test>",
    accountId: "account-1",
    subject: "Draft subject",
    recipients: [{ name: "Recipient", address: "recipient@example.test" }],
    updatedAt: timestamp,
  }));
  const deleteDraft = vi.fn<MailApplicationService["deleteDraft"]>(async () => undefined);
  const deleteAccount = vi.fn<MailApplicationService["deleteAccount"]>(async () => undefined);
  const updateMessageFlags = vi.fn<MailApplicationService["updateMessageFlags"]>(async () => undefined);
  const moveMessage = vi.fn<MailApplicationService["moveMessage"]>(async () => undefined);
  const prepareSubmission = vi.fn<MailApplicationService["prepareSubmission"]>(async () => ({
    submissionId: "submission-1",
    idempotencyKey: "key-1",
    accountId: "account-1",
    status: "pending",
  }));
  const submitPreparedMail = vi.fn<MailApplicationService["submitPreparedMail"]>(async () => ({
    submissionId: "submission-1",
    idempotencyKey: "key-1",
    accountId: "account-1",
    status: "pending",
  }));

  const service: MailApplicationService = {
    listAccounts,
    listFolders,
    listMessages,
    searchMessages,
    getMessage,
    getThread,
    listAttachments,
    syncAccount,
    createDraft,
    updateDraft,
    deleteDraft,
    deleteAccount,
    updateMessageFlags,
    moveMessage,
    prepareSubmission,
    submitPreparedMail,
  };
  return { service, listAccounts, listFolders, listMessages, searchMessages, getMessage, getThread, listAttachments, createDraft, updateDraft, deleteDraft, deleteAccount, moveMessage, updateMessageFlags, prepareSubmission, submitPreparedMail };
}

describe("Agent mail tools", () => {
  it("reuses the published external read request and result schemas", () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));

    for (const contract of externalReadMailContracts) {
      const tool = registry.get(contract.toolName);
      expect(tool).toBeDefined();
      expect(tool?.inputSchema).toBe(contract.inputSchema);
      expect(tool?.outputSchema).toBe(contract.outputSchema);
      expect(tool?.descriptor.availableToExternal).toBe(true);
    }
  });

  it("rejects strict invalid input before any mail facade method runs", () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));

    const resolution = registry.resolve(call("messages.list", { limit: 10, unexpected: true }));

    expect(resolution).toMatchObject({ ok: false, error: { code: "TOOL_INPUT_INVALID" } });
    expect(fake.listMessages).not.toHaveBeenCalled();
  });

  it("denies an explicit account outside the execution context before calling the facade", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const draftTool = registry.get("mail.draft.create");
    expect(draftTool).toBeDefined();

    const outcome = await draftTool!.execute(context(), {
      accountId: "account-2",
      to: [{ address: "recipient@example.test" }],
      subject: "Scope check",
      text: "Private draft body",
    });

    expect(outcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(fake.createDraft).not.toHaveBeenCalled();
  });

  it("creates a scoped draft and returns only safe draft metadata", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const draftTool = registry.get("mail.draft.create");
    expect(draftTool).toBeDefined();

    const outcome = await draftTool!.execute(context(), {
      accountId: "account-1",
      to: [{ name: "Recipient", address: "recipient@example.test" }],
      cc: [{ address: "copy@example.test" }],
      subject: "Draft subject",
      text: "PRIVATE_DRAFT_BODY",
    });

    expect(outcome).toMatchObject({
      ok: true,
      value: {
        draft: {
          id: "<draft-1@example.test>",
          accountId: "account-1",
          subject: "Draft subject",
        },
      },
    });
    if (outcome.ok) expect(JSON.stringify(outcome.value)).not.toContain("PRIVATE_DRAFT_BODY");
    expect(fake.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({ accountIds: ["account-1"] }),
      expect.objectContaining({
        accountId: "account-1",
        text: "PRIVATE_DRAFT_BODY",
        to: [{ name: "Recipient", address: "recipient@example.test" }],
      }),
    );
    expect(draftTool!.descriptor).toMatchObject({
      executionMode: "draft",
      requiredScopes: ["write:drafts"],
      availableToExternal: true,
      confirmationPolicy: "required",
      confirmationAction: "create-draft",
    });
    expect(draftTool!.confirmationPreview?.({
      accountId: "account-1",
      to: [{ address: "recipient@example.test" }],
      subject: "Draft subject",
      text: "PRIVATE_DRAFT_BODY",
    }, "en-US")).toMatchObject({
      title: "Create mail draft",
      fields: expect.arrayContaining([
        expect.objectContaining({ label: "Body preview (18 characters)", value: "PRIVATE_DRAFT_BODY" }),
      ]),
    });
  });

  it("updates and deletes only scoped drafts after the Runtime has authorized their confirmation", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const updateTool = registry.get("mail.draft.update");
    const deleteTool = registry.get("mail.draft.delete");
    expect(updateTool).toBeDefined();
    expect(deleteTool).toBeDefined();

    const update = await updateTool!.execute(context(["account-1"], ["draft-1"]), {
      draftId: "draft-1",
      accountId: "account-1",
      to: [{ address: "recipient@example.test" }],
      subject: "Updated subject",
      text: "PRIVATE_UPDATED_DRAFT_BODY",
    });
    const deletion = await deleteTool!.execute(context(["account-1"], ["draft-1"]), { accountId: "account-1", draftId: "draft-1" });

    expect(update).toMatchObject({ ok: true, value: { draft: { accountId: "account-1", subject: "Draft subject" } } });
    expect(JSON.stringify(update)).not.toContain("PRIVATE_UPDATED_DRAFT_BODY");
    expect(deletion).toEqual({ ok: true, value: { accountId: "account-1", draftId: "draft-1", deleted: true } });
    expect(fake.updateDraft).toHaveBeenCalledWith(
      expect.objectContaining({ accountIds: ["account-1"] }),
      expect.objectContaining({ draftId: "draft-1", text: "PRIVATE_UPDATED_DRAFT_BODY" }),
    );
    expect(fake.deleteDraft).toHaveBeenCalledWith(expect.objectContaining({ accountIds: ["account-1"] }), "account-1", "draft-1");
    expect(updateTool!.descriptor).toMatchObject({ confirmationPolicy: "required", confirmationAction: "update-draft" });
    expect(deleteTool!.descriptor).toMatchObject({ confirmationPolicy: "required", confirmationAction: "delete-draft" });
    expect(deleteTool!.confirmationPreview?.({ accountId: "account-1", draftId: "draft-1" }, "en-US")).toMatchObject({
      fields: [
        { label: "Account", value: "account-1" },
        { label: "Draft ID", value: "draft-1" },
      ],
    });
  });

  it("does not present an in-flight draft cancellation as a safe retry", async () => {
    const fake = fakeMailApplication();
    fake.createDraft.mockRejectedValueOnce(Object.assign(
      new Error("The remote IMAP APPEND outcome is unknown."),
      { code: "draft_operation_outcome_unknown" },
    ));
    const registry = createToolRegistry(createMailTools(fake.service));
    const draftTool = registry.get("mail.draft.create");
    expect(draftTool).toBeDefined();

    const outcome = await draftTool!.execute(context(), {
      accountId: "account-1",
      to: [{ address: "recipient@example.test" }],
      subject: "Draft subject",
      text: "PRIVATE_DRAFT_BODY",
    });

    expect(outcome).toMatchObject({
      ok: false,
      error: {
        code: "CONFLICT",
        retryable: false,
        suggestion: expect.stringContaining("Check Drafts"),
      },
    });
  });

  it("rejects draft updates and deletions outside the exact message scope before calling the facade", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const updateTool = registry.get("mail.draft.update");
    const deleteTool = registry.get("mail.draft.delete");
    expect(updateTool).toBeDefined();
    expect(deleteTool).toBeDefined();

    const scopedContext = context(["account-1"], ["draft-in-scope"]);
    const update = await updateTool!.execute(scopedContext, {
      draftId: "draft-outside-scope",
      accountId: "account-1",
      to: [{ address: "recipient@example.test" }],
      subject: "Updated subject",
      text: "PRIVATE_UPDATED_DRAFT_BODY",
    });
    const deletion = await deleteTool!.execute(scopedContext, {
      accountId: "account-1",
      draftId: "draft-outside-scope",
    });

    expect(update).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(deletion).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(fake.updateDraft).not.toHaveBeenCalled();
    expect(fake.deleteDraft).not.toHaveBeenCalled();
  });

  it("returns message metadata only from lists and forwards only the context account scope", async () => {
    const fake = fakeMailApplication();
    fake.listMessages.mockResolvedValue({
      // The body keys are deliberately present on this fixture: the point of
      // the test is that the tool output drops them even if the facade leaked
      // them, so the cast past MailMessageView is the scenario, not a shortcut.
      items: [{
        id: "message-1",
        accountId: "account-1",
        mailbox: "INBOX",
        threadId: "thread-1",
        subject: "Private subject",
        from: { name: "Sender", address: "sender@example.test" },
        sentAt: timestamp,
        snippet: "Preview text",
        flags: ["\\Seen"],
        hasAttachments: false,
        textBody: "PRIVATE_LIST_BODY",
        htmlBody: "<p>PRIVATE_LIST_HTML</p>",
      } as MailMessageView],
      nextCursor: "1",
    });
    const registry = createToolRegistry(createMailTools(fake.service));
    const messagesTool = registry.get("messages.list");
    expect(messagesTool).toBeDefined();

    const outcome = await messagesTool!.execute(context(["account-1"], ["message-1"]), { limit: 10 });

    expect(outcome).toMatchObject({
      ok: true,
      value: {
        messages: [{ id: "message-1", subject: "Private subject" }],
        nextCursor: "1",
      },
    });
    if (outcome.ok) {
      const serialized = JSON.stringify(outcome.value);
      expect(serialized).not.toContain("PRIVATE_LIST_BODY");
      expect(serialized).not.toContain("PRIVATE_LIST_HTML");
    }
    expect(fake.listMessages).toHaveBeenCalledWith(
      expect.objectContaining({ accountIds: ["account-1"], allowedMessageIds: ["message-1"] }),
      expect.objectContaining({ accountIds: ["account-1"], limit: 10 }),
    );
  });

  it("reports summary truncation from the cursor instead of the item count", async () => {
    const fake = fakeMailApplication();
    // listMessages always caps items at the limit, so the item count can never
    // prove that more rows exist; the cursor is the only signal.
    fake.listMessages.mockResolvedValue({ items: [mailMessage("message-1")], nextCursor: "1" });
    fake.getMessage.mockResolvedValue(mailDetail("message-1"));
    const registry = createToolRegistry(createMailTools(fake.service));
    const tool = registry.get("mail.summarize");
    expect(tool).toBeDefined();

    const page = await tool!.execute(context(["account-1"]), { limit: 1 });
    expect(page).toMatchObject({ ok: true, value: { truncated: true, nextCursor: "1" } });

    // The cursor handed back must pass this tool's own strict input schema,
    // otherwise a truncated digest cannot be paged.
    const paged = registry.resolve(call("mail.summarize", { limit: 1, cursor: "1" }));
    expect(paged).toMatchObject({ ok: true });
    if (paged.ok) {
      const pagedResult = await registry.executeResolved(paged, context(["account-1"]));
      expect(pagedResult.status).toBe("succeeded");
      expect(fake.listMessages).toHaveBeenLastCalledWith(
        expect.objectContaining({ accountIds: ["account-1"] }),
        expect.objectContaining({ cursor: "1", limit: 1 }),
      );
    }

    fake.listMessages.mockResolvedValue({ items: [mailMessage("message-1")] });
    const lastPage = await tool!.execute(context(["account-1"]), { limit: 1 });
    expect(lastPage).toMatchObject({ ok: true, value: { truncated: false } });
    expect((lastPage as { value: Record<string, unknown> }).value.nextCursor).toBeUndefined();
  });

  it("rejects direct reads outside an exact message scope before calling the facade", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const messageTool = registry.get("messages.get");
    const attachmentsTool = registry.get("attachments.list");
    expect(messageTool).toBeDefined();
    expect(attachmentsTool).toBeDefined();

    const scoped = context(["account-1"], ["message-1"]);
    const messageOutcome = await messageTool!.execute(scoped, { messageId: "message-2" });
    const attachmentsOutcome = await attachmentsTool!.execute(scoped, { messageId: "message-2" });

    expect(messageOutcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(attachmentsOutcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(fake.getMessage).not.toHaveBeenCalled();
    expect(fake.listAttachments).not.toHaveBeenCalled();
  });

  it("fails closed when a mail facade returns messages outside the exact scope", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const messagesTool = registry.get("messages.list");
    const messageTool = registry.get("messages.get");
    const threadTool = registry.get("threads.get");
    const attachmentsTool = registry.get("attachments.list");
    expect(messagesTool).toBeDefined();
    expect(messageTool).toBeDefined();
    expect(threadTool).toBeDefined();
    expect(attachmentsTool).toBeDefined();

    fake.listMessages.mockResolvedValue({
      items: [mailMessage("message-1"), mailMessage("message-2", "account-1", "SCOPE_ESCAPE_CANARY")],
    });
    fake.getMessage.mockResolvedValue(mailDetail("message-2", "account-1", "SCOPE_ESCAPE_CANARY"));
    fake.getThread.mockResolvedValue([
      mailDetail("message-1"),
      mailDetail("message-2", "account-1", "SCOPE_ESCAPE_CANARY"),
    ]);
    const scoped = context(["account-1"], ["message-1"]);

    const listOutcome = await messagesTool!.execute(scoped, { limit: 10 });
    const getOutcome = await messageTool!.execute(scoped, { messageId: "message-1" });
    const threadOutcome = await threadTool!.execute(scoped, { threadId: "thread-1" });
    const attachmentsOutcome = await attachmentsTool!.execute(scoped, { messageId: "message-1" });

    for (const outcome of [listOutcome, getOutcome, threadOutcome, attachmentsOutcome]) {
      expect(outcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
      expect(JSON.stringify(outcome)).not.toContain("SCOPE_ESCAPE_CANARY");
    }
    expect(fake.listAttachments).not.toHaveBeenCalled();
  });

  it("rejects a batch read with no or too many message ids before any facade call", () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));

    const empty = registry.resolve(call("messages.batch_get", { messageIds: [] }));
    const tooMany = registry.resolve(call("messages.batch_get", {
      messageIds: Array.from({ length: 11 }, (_, index) => `message-${index + 1}`),
    }));

    expect(empty).toMatchObject({ ok: false, error: { code: "TOOL_INPUT_INVALID" } });
    expect(tooMany).toMatchObject({ ok: false, error: { code: "TOOL_INPUT_INVALID" } });
    expect(fake.getMessage).not.toHaveBeenCalled();
  });

  it("returns full content for found messages and a notFound list for missing ones", async () => {
    const fake = fakeMailApplication();
    fake.getMessage.mockImplementation(async (_context: unknown, messageId: string) =>
      messageId === "message-1" ? mailDetail("message-1") : undefined,
    );
    const registry = createToolRegistry(createMailTools(fake.service));
    const batchTool = registry.get("messages.batch_get");
    expect(batchTool).toBeDefined();

    const outcome = await batchTool!.execute(context(["account-1"], ["message-1", "message-2"]), {
      messageIds: ["message-1", "message-2"],
    });

    expect(outcome).toMatchObject({
      ok: true,
      value: {
        messages: [{
          id: "message-1",
          accountId: "account-1",
          subject: "Private subject",
          text: "PRIVATE_MESSAGE_BODY",
          bodyTruncated: false,
        }],
        notFound: ["message-2"],
      },
    });
    if (outcome.ok) {
      const serialized = JSON.stringify(outcome.value);
      expect(serialized).not.toContain("PRIVATE_MESSAGE_HTML");
      expect(serialized).not.toContain("htmlBody");
    }
    expect(fake.getMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ accountIds: ["account-1"], allowedMessageIds: ["message-1", "message-2"] }),
      "message-1",
    );
    expect(fake.getMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ accountIds: ["account-1"], allowedMessageIds: ["message-1", "message-2"] }),
      "message-2",
    );
    expect(batchTool!.descriptor).toMatchObject({
      name: "messages.batch_get",
      category: "messages",
      executionMode: "read",
      requiredScopes: ["read:messages"],
      accountAccess: "optional",
      confirmationPolicy: "never",
      availableToExternal: true,
    });
  });

  it("deduplicates repeated message ids in a batch read so each message is fetched once", async () => {
    const fake = fakeMailApplication();
    fake.getMessage.mockImplementation(async (_context: unknown, messageId: string) =>
      messageId === "message-1" ? mailDetail("message-1") : undefined,
    );
    const registry = createToolRegistry(createMailTools(fake.service));
    const batchTool = registry.get("messages.batch_get");
    expect(batchTool).toBeDefined();

    const outcome = await batchTool!.execute(context(["account-1"], ["message-1", "message-2"]), {
      messageIds: ["message-1", "message-1", "message-2", "message-2"],
    });

    expect(outcome).toMatchObject({
      ok: true,
      value: {
        messages: [{ id: "message-1", accountId: "account-1" }],
        notFound: ["message-2"],
      },
    });
    expect(fake.getMessage).toHaveBeenCalledTimes(2);
    expect(fake.getMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ accountIds: ["account-1"], allowedMessageIds: ["message-1", "message-2"] }),
      "message-1",
    );
    expect(fake.getMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ accountIds: ["account-1"], allowedMessageIds: ["message-1", "message-2"] }),
      "message-2",
    );
  });

  it("caps a batch read at the aggregate budget and keeps the strict detail shape", async () => {
    const fake = fakeMailApplication();
    fake.getMessage.mockImplementation(async (_context: unknown, messageId: string) => ({
      ...mailDetail(messageId),
      // Ten full bodies would otherwise be tens of thousands of tokens.
      textBody: "B".repeat(6_000),
    }));
    const registry = createToolRegistry(createMailTools(fake.service));
    const batchTool = registry.get("messages.batch_get");

    const ids = Array.from({ length: 10 }, (_, index) => `message-${index + 1}`);
    const outcome = await batchTool!.execute(context(["account-1"], ids), { messageIds: ids });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const value = outcome.value as ExternalMessagesBatchGetOutput;
    // The whole result parses against the strict external contract.
    const parsed = externalMessagesBatchGetOutputSchema.safeParse(value);
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
    expect(value.truncated).toBe(true);
    expect(value.omittedBodyCount).toBeGreaterThan(0);
    expect(estimateTokens(value)).toBeLessThanOrEqual(1_500);
    // Bodies that did not fit are metadata-only, never a half object.
    const omitted = value.messages.filter((message) => message.bodyTruncated && message.text === "");
    expect(omitted.length).toBe(value.omittedBodyCount);
    for (const message of value.messages) {
      expect(typeof message.id).toBe("string");
      expect(typeof message.accountId).toBe("string");
      expect(Array.isArray(message.flags)).toBe(true);
    }
  });

  it("omits a whole message when even its metadata exceeds the batch budget", async () => {
    const fake = fakeMailApplication();
    fake.getMessage.mockImplementation(async (_context: unknown, messageId: string) => ({
      ...mailDetail(messageId),
      // 64 flags x 128 characters is metadata alone, well past 1_500 tokens.
      flags: Array.from({ length: 64 }, () => "F".repeat(128)),
    }));
    const registry = createToolRegistry(createMailTools(fake.service));
    const batchTool = registry.get("messages.batch_get");

    const outcome = await batchTool!.execute(context(["account-1"], ["message-1"]), {
      messageIds: ["message-1"],
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const value = outcome.value as ExternalMessagesBatchGetOutput;
    expect(value.messages).toEqual([]);
    expect(value.omittedMessageCount).toBe(1);
    expect(value.truncated).toBe(true);
    const parsed = externalMessagesBatchGetOutputSchema.safeParse(value);
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  });

  it("survives the run engine's outer shrink with its truncation counters intact", async () => {
    // The tool's 1_500-token cap is not assumed to be smaller than the outer
    // per-result budget: a smaller outer budget must still leave the top-level
    // `omittedBodyCount` / `omittedMessageCount` readable.
    const fake = fakeMailApplication();
    fake.getMessage.mockImplementation(async (_context: unknown, messageId: string) => ({
      ...mailDetail(messageId),
      textBody: "C".repeat(6_000),
    }));
    const registry = createToolRegistry(createMailTools(fake.service));
    const batchTool = registry.get("messages.batch_get");
    const ids = Array.from({ length: 10 }, (_, index) => `message-${index + 1}`);
    const outcome = await batchTool!.execute(context(["account-1"], ids), { messageIds: ids });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const outerBudget = 400;
    const shrunk = shrinkToolOutput(outcome.value, outerBudget);
    const value = shrunk.value as Record<string, unknown>;
    expect(estimateTokens(value)).toBeLessThanOrEqual(outerBudget);
    expect(value.truncated).toBe(true);
    expect(value.omittedBodyCount).toBeGreaterThan(0);
    expect(value.omittedMessageCount).toBeUndefined();
  });

  it("rejects a batch read when any requested message is outside the exact scope before calling the facade", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const batchTool = registry.get("messages.batch_get");
    expect(batchTool).toBeDefined();

    const outcome = await batchTool!.execute(context(["account-1"], ["message-1"]), {
      messageIds: ["message-2", "message-1"],
    });

    expect(outcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(fake.getMessage).not.toHaveBeenCalled();
  });

  it("fails closed when a batch read returns a message outside the exact scope", async () => {
    const fake = fakeMailApplication();
    fake.getMessage.mockResolvedValue(mailDetail("message-2", "account-1", "SCOPE_ESCAPE_CANARY"));
    const registry = createToolRegistry(createMailTools(fake.service));
    const batchTool = registry.get("messages.batch_get");
    expect(batchTool).toBeDefined();

    const outcome = await batchTool!.execute(context(["account-1"], ["message-1"]), {
      messageIds: ["message-1"],
    });

    expect(outcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(JSON.stringify(outcome)).not.toContain("SCOPE_ESCAPE_CANARY");
  });

  it("fails closed when a mail facade returns accounts or folders outside the pairing account scope", async () => {
    const fake = fakeMailApplication();
    fake.listAccounts.mockResolvedValue([{
      id: "account-2",
      email: "outside@example.test",
      provider: "custom",
      displayName: "SCOPE_ESCAPE_CANARY",
      status: "connected",
      lastSyncedAt: timestamp,
    }]);
    fake.listFolders.mockResolvedValue([{
      accountId: "account-2",
      path: "INBOX",
      name: "SCOPE_ESCAPE_CANARY",
      specialUse: "inbox",
      total: 1,
      unseen: 0,
    }]);
    const registry = createToolRegistry(createMailTools(fake.service));
    const accountsTool = registry.get("accounts.list");
    const foldersTool = registry.get("folders.list");
    expect(accountsTool).toBeDefined();
    expect(foldersTool).toBeDefined();

    const accountsOutcome = await accountsTool!.execute(context(["account-1"]), {});
    const foldersOutcome = await foldersTool!.execute(context(["account-1"]), { accountId: "account-1" });

    for (const outcome of [accountsOutcome, foldersOutcome]) {
      expect(outcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
      expect(JSON.stringify(outcome)).not.toContain("SCOPE_ESCAPE_CANARY");
    }
  });

  it("deletes a scoped account after a visible confirmation", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const deleteTool = registry.get("accounts.delete");
    expect(deleteTool).toBeDefined();

    const outcome = await deleteTool!.execute(context(["account-1"]), { accountId: "account-1" });

    expect(outcome).toEqual({ ok: true, value: { accountId: "account-1", deleted: true } });
    expect(fake.deleteAccount).toHaveBeenCalledWith(
      expect.objectContaining({ accountIds: ["account-1"] }),
      "account-1",
    );
    expect(deleteTool!.descriptor).toMatchObject({
      name: "accounts.delete",
      executionMode: "high-risk",
      requiredScopes: ["manage:accounts"],
      accountAccess: "required",
      confirmationPolicy: "required",
      confirmationAction: "delete-account",
      availableToExternal: false,
    });
    expect(deleteTool!.confirmationPreview?.({ accountId: "account-1" }, "en-US")).toMatchObject({
      title: "Delete mail account",
      fields: [{ label: "Account", value: "account-1" }],
    });
    expect(deleteTool!.confirmationPreview?.({ accountId: "account-1" }, "zh-CN")).toMatchObject({
      title: "删除邮箱账户",
    });
  });

  it("rejects deleting an account outside the exact scope before calling the facade", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const deleteTool = registry.get("accounts.delete");
    expect(deleteTool).toBeDefined();

    const outcome = await deleteTool!.execute(context(["account-1"]), { accountId: "account-2" });

    expect(outcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(fake.deleteAccount).not.toHaveBeenCalled();
  });

  it("searches mail through the published contract schema and reports freshness structurally", async () => {
    const fake = fakeMailApplication();
    fake.searchMessages.mockResolvedValueOnce({
      items: [mailMessage("message-1")],
      total: 3,
      truncated: true,
      nextCursor: "20",
      searchedFrom: "2026-04-01T00:00:00.000Z",
      newestLocalAt: "2026-07-10T09:00:00.000Z",
    });
    const registry = createToolRegistry(createMailTools(fake.service));
    const tool = registry.get("messages.search");
    expect(tool).toBeDefined();

    const outcome = await tool!.execute(context(["account-1"]), {
      query: "invoice",
      accountId: "account-1",
      mailbox: "INBOX",
      subject: "July",
      hasAttachments: true,
      after: "2026-04-01T00:00:00.000Z",
      limit: 5,
      cursor: "0",
    });

    expect(outcome).toMatchObject({
      ok: true,
      value: {
        query: "invoice",
        total: 3,
        truncated: true,
        nextCursor: "20",
        searchedFrom: "2026-04-01T00:00:00.000Z",
        newestLocalAt: "2026-07-10T09:00:00.000Z",
      },
    });
    // Every filter reaches the facade unchanged, and `accountId` narrows the
    // search's own account scope rather than the conversation scope.
    expect(fake.searchMessages).toHaveBeenCalledWith(
      expect.objectContaining({ accountIds: ["account-1"] }),
      {
        accountIds: ["account-1"],
        query: "invoice",
        mailbox: "INBOX",
        subject: "July",
        hasAttachments: true,
        after: "2026-04-01T00:00:00.000Z",
        limit: 5,
        cursor: "0",
      },
    );
    expect(tool!.descriptor).toMatchObject({
      name: "messages.search",
      executionMode: "read",
      requiredScopes: ["read:messages"],
      confirmationPolicy: "never",
      availableToExternal: true,
    });
  });

  it("refuses to search an account outside the conversation scope", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const tool = registry.get("messages.search");
    expect(tool).toBeDefined();

    const outcome = await tool!.execute(context(["account-1"]), { query: "invoice", accountId: "account-2" });

    expect(outcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(fake.searchMessages).not.toHaveBeenCalled();
  });

  it("resolves an account email to its scoped account ID when searching", async () => {
    const fake = fakeMailApplication();
    fake.listAccounts.mockResolvedValue([{
      id: "account-1",
      email: "user@example.com",
      provider: "custom",
      displayName: "User",
      status: "connected",
      lastSyncedAt: timestamp,
    }]);
    fake.searchMessages.mockResolvedValue({
      items: [],
      total: 0,
      truncated: false,
    });
    const registry = createToolRegistry(createMailTools(fake.service));
    const tool = registry.get("messages.search");
    expect(tool).toBeDefined();

    const outcome = await tool!.execute(context(["account-1"]), {
      query: "invoice",
      accountId: "user@example.com",
    });

    expect(outcome.ok).toBe(true);
    expect(fake.searchMessages).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ accountIds: ["account-1"], query: "invoice" }),
    );
  });

  it("moves a scoped message to archive or trash after confirmation", async () => {    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const moveTool = registry.get("messages.move");
    expect(moveTool).toBeDefined();

    const outcome = await moveTool!.execute(context(["account-1"], ["message-1"]), {
      messageId: "message-1",
      target: "archive",
    });

    expect(outcome).toEqual({ ok: true, value: { messageId: "message-1", target: "archive" } });
    expect(fake.moveMessage).toHaveBeenCalledWith(
      expect.objectContaining({ accountIds: ["account-1"], allowedMessageIds: ["message-1"] }),
      "message-1",
      { target: "archive" },
    );
    expect(moveTool!.descriptor).toMatchObject({
      name: "messages.move",
      executionMode: "write",
      requiredScopes: ["write:mail"],
      confirmationPolicy: "required",
      confirmationAction: "move-mail",
    });
    expect(moveTool!.confirmationPreview?.({ messageId: "message-1", target: "trash" }, "en-US")).toMatchObject({
      title: "Move mail message",
      fields: [
        { label: "Message ID", value: "message-1" },
        { label: "Target", value: "trash" },
      ],
    });
  });

  it("moves a scoped message to an explicit folder after confirmation", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const moveTool = registry.get("messages.move");
    expect(moveTool).toBeDefined();

    const outcome = await moveTool!.execute(context(["account-1"], ["message-1"]), {
      messageId: "message-1",
      folder: "Projects/2026",
    });

    expect(outcome).toEqual({ ok: true, value: { messageId: "message-1", folder: "Projects/2026" } });
    expect(fake.moveMessage).toHaveBeenCalledWith(
      expect.objectContaining({ accountIds: ["account-1"], allowedMessageIds: ["message-1"] }),
      "message-1",
      { folder: "Projects/2026" },
    );
    // The confirmation card names the real destination, not a shortcut label.
    expect(moveTool!.confirmationPreview?.({ messageId: "message-1", folder: "Projects/2026" }, "en-US")).toMatchObject({
      fields: [
        { label: "Message ID", value: "message-1" },
        { label: "Target", value: "Projects/2026" },
      ],
    });
  });

  it("rejects moving a message outside the exact scope before calling the facade", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const moveTool = registry.get("messages.move");
    expect(moveTool).toBeDefined();

    const outcome = await moveTool!.execute(context(["account-1"], ["message-1"]), {
      messageId: "message-2",
      target: "trash",
    });

    expect(outcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(fake.moveMessage).not.toHaveBeenCalled();
  });

  it("surfaces the underlying mail-service reason when a move cannot complete", async () => {
    const fake = fakeMailApplication();
    fake.moveMessage.mockRejectedValueOnce(new Error("这个邮箱没有提供可用的归档文件夹。"));
    const registry = createToolRegistry(createMailTools(fake.service));
    const moveTool = registry.get("messages.move");
    expect(moveTool).toBeDefined();

    const outcome = await moveTool!.execute(context(["account-1"], ["message-1"]), {
      messageId: "message-1",
      target: "archive",
    });

    expect(outcome).toMatchObject({
      ok: false,
      error: {
        code: "TOOL_EXECUTION_FAILED",
        retryable: true,
        suggestion: "这个邮箱没有提供可用的归档文件夹。",
      },
    });
  });

  it("sets the read or starred flag on a scoped message after confirmation", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const flagTool = registry.get("messages.set-flag");
    expect(flagTool).toBeDefined();

    const seen = await flagTool!.execute(context(["account-1"], ["message-1"]), {
      messageId: "message-1",
      flag: "seen",
      value: true,
    });
    const flagged = await flagTool!.execute(context(["account-1"], ["message-1"]), {
      messageId: "message-1",
      flag: "flagged",
      value: false,
    });

    expect(seen).toEqual({ ok: true, value: { messageId: "message-1", flag: "seen", value: true } });
    expect(flagged).toEqual({ ok: true, value: { messageId: "message-1", flag: "flagged", value: false } });
    expect(fake.updateMessageFlags).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ accountIds: ["account-1"], allowedMessageIds: ["message-1"] }),
      "message-1",
      { seen: true },
    );
    expect(fake.updateMessageFlags).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ accountIds: ["account-1"], allowedMessageIds: ["message-1"] }),
      "message-1",
      { flagged: false },
    );
    expect(flagTool!.descriptor).toMatchObject({
      name: "messages.set-flag",
      executionMode: "write",
      requiredScopes: ["write:mail"],
      confirmationPolicy: "required",
      confirmationAction: "update-message-state",
    });
  });

  it("prepares and submits a mail message through the durable outbox", async () => {
    const fake = fakeMailApplication();
    fake.prepareSubmission.mockResolvedValue({
      submissionId: "submission-1",
      idempotencyKey: "key-1",
      accountId: "account-1",
      status: "pending",
    });
    fake.submitPreparedMail.mockResolvedValue({
      submissionId: "submission-1",
      accountId: "account-1",
      status: "submitted",
    });
    const registry = createToolRegistry(createMailTools(fake.service));
    const sendTool = registry.get("messages.send");
    expect(sendTool).toBeDefined();

    const outcome = await sendTool!.execute(context(), {
      accountId: "account-1",
      to: [{ name: "Recipient", address: "recipient@example.test" }],
      subject: "Send subject",
      text: "PRIVATE_SEND_BODY",
    });

    expect(outcome).toEqual({ ok: true, value: { submissionId: "submission-1", deliveryStatus: "submitted" } });
    expect(fake.prepareSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ accountIds: ["account-1"] }),
      expect.objectContaining({ accountId: "account-1", subject: "Send subject", text: "PRIVATE_SEND_BODY" }),
    );
    expect(fake.submitPreparedMail).toHaveBeenCalledWith(
      expect.objectContaining({ accountIds: ["account-1"] }),
      "submission-1",
    );
    expect(sendTool!.descriptor).toMatchObject({
      name: "messages.send",
      executionMode: "high-risk",
      requiredScopes: ["write:mail"],
      confirmationPolicy: "required",
      confirmationAction: "send-mail",
      timeoutMs: 60_000,
    });
    if (outcome.ok) expect(JSON.stringify(outcome.value)).not.toContain("PRIVATE_SEND_BODY");
  });

  it("rejects sending from an account outside the execution context before calling the facade", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const sendTool = registry.get("messages.send");
    expect(sendTool).toBeDefined();

    const outcome = await sendTool!.execute(context(), {
      accountId: "account-2",
      to: [{ address: "recipient@example.test" }],
      subject: "Scope check",
      text: "Private send body",
    });

    expect(outcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(fake.prepareSubmission).not.toHaveBeenCalled();
    expect(fake.submitPreparedMail).not.toHaveBeenCalled();
  });

  it("creates a reply draft defaulting to the original sender and Re: subject", async () => {
    const fake = fakeMailApplication();
    fake.getMessage.mockResolvedValue(mailDetail("message-1", "account-1", "Project update"));
    const registry = createToolRegistry(createMailTools(fake.service));
    const replyTool = registry.get("mail.reply");
    expect(replyTool).toBeDefined();

    const outcome = await replyTool!.execute(context(["account-1"], ["message-1"]), {
      accountId: "account-1",
      messageId: "message-1",
      text: "PRIVATE_REPLY_BODY",
    });

    expect(outcome).toMatchObject({
      ok: true,
      value: { draft: { accountId: "account-1", subject: "Draft subject" } },
    });
    expect(fake.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({ accountIds: ["account-1"], allowedMessageIds: ["message-1"] }),
      expect.objectContaining({
        accountId: "account-1",
        to: [{ name: "Sender", address: "sender@example.test" }],
        subject: "Re: Project update",
        text: "PRIVATE_REPLY_BODY",
        inReplyTo: "thread-1",
      }),
    );
    expect(replyTool!.descriptor).toMatchObject({
      name: "mail.reply",
      executionMode: "draft",
      requiredScopes: ["write:mail", "read:messages"],
      confirmationPolicy: "required",
      confirmationAction: "reply-mail",
    });
    if (outcome.ok) expect(JSON.stringify(outcome.value)).not.toContain("PRIVATE_REPLY_BODY");
  });

  it("rejects a reply draft when the original message is outside the exact scope", async () => {
    const fake = fakeMailApplication();
    const registry = createToolRegistry(createMailTools(fake.service));
    const replyTool = registry.get("mail.reply");
    expect(replyTool).toBeDefined();

    const outcome = await replyTool!.execute(context(["account-1"], ["message-1"]), {
      accountId: "account-1",
      messageId: "message-2",
      text: "PRIVATE_REPLY_BODY",
    });

    expect(outcome).toMatchObject({ ok: false, error: { code: "SCOPE_DENIED" } });
    expect(fake.getMessage).not.toHaveBeenCalled();
    expect(fake.createDraft).not.toHaveBeenCalled();
  });
});
