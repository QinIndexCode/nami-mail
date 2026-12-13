import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough, Readable } from "node:stream";
import {
  mcpReadOnlyToolNames,
  mcpWriteToolNames,
  NamiMailMcpStdioSession,
  NamiMailMcpToolAdapter,
  runNamiMailMcpStdio,
  type NamiMailMcpBrokerClient,
} from "../src/agent/mcp.mts";

const requestId = "123e4567-e89b-12d3-a456-426614174004";
const mcpProtocolVersion = "2025-03-26";
const expectedToolNames = [
  "namimail_accounts_list",
  "namimail_folders_list",
  "namimail_messages_list",
  "namimail_messages_search",
  "namimail_mail_summarize",
  "namimail_message_get",
  "namimail_messages_batch_get",
  "namimail_threads_get",
  "namimail_attachments_list",
  "namimail_draft_create",
  "namimail_draft_update",
  "namimail_draft_delete",
  "namimail_messages_move",
  "namimail_messages_set_flag",
  "namimail_messages_send",
  "namimail_mail_reply",
];

function adapterWith(broker: NamiMailMcpBrokerClient) {
  return new NamiMailMcpToolAdapter({
    broker,
    createRequestId: () => requestId,
    now: () => 10,
  });
}

function listedSchema(adapter: NamiMailMcpToolAdapter, name: string) {
  const tool = adapter.listTools().find((candidate) => candidate.name === name);
  assert.ok(tool, `Expected MCP tool ${name} to be listed.`);
  return tool.inputSchema as { additionalProperties?: unknown; required?: unknown; properties?: unknown };
}

test("MCP exposes exactly the sixteen External Mail v1 read and write tools with strict schemas", () => {
  const adapter = adapterWith({
    transport: "windows-named-pipe",
    async invoke() { return null; },
  });
  assert.deepEqual([...mcpReadOnlyToolNames], expectedToolNames.slice(0, 9));
  assert.deepEqual([...mcpWriteToolNames], expectedToolNames.slice(9));
  assert.deepEqual(adapter.listTools().map((tool) => tool.name), expectedToolNames);
  const readTools = adapter.listTools().slice(0, 9);
  const writeTools = adapter.listTools().slice(9);
  assert.equal(readTools.every((tool) => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint), true);
  assert.equal(writeTools.every((tool) => !tool.annotations.readOnlyHint), true);
  assert.equal(writeTools.find((tool) => tool.name === "namimail_draft_delete")?.annotations.destructiveHint, true);
  assert.equal(writeTools.find((tool) => tool.name === "namimail_messages_send")?.annotations.destructiveHint, false);
  assert.equal(adapter.listTools().some((tool) => "brokerCommand" in tool), false);
  assert.equal(listedSchema(adapter, "namimail_accounts_list").additionalProperties, false);
  assert.deepEqual(listedSchema(adapter, "namimail_folders_list").required, ["accountId"]);
  assert.deepEqual(listedSchema(adapter, "namimail_message_get").required, ["messageId"]);
  assert.deepEqual(listedSchema(adapter, "namimail_threads_get").required, ["threadId"]);
  assert.deepEqual(listedSchema(adapter, "namimail_messages_batch_get").required, ["messageIds"]);
  assert.deepEqual(listedSchema(adapter, "namimail_attachments_list").required, ["messageId"]);
  assert.deepEqual(listedSchema(adapter, "namimail_draft_delete").required, ["accountId", "draftId"]);
  const sendRequired = listedSchema(adapter, "namimail_messages_send").required as string[];
  assert.equal(sendRequired.includes("accountId") && sendRequired.includes("to") && sendRequired.includes("subject") && sendRequired.includes("text"), true);
});

test("MCP calls map each External Mail v1 tool to its exact broker command and input", async () => {
  const received: Array<{ command: string; arguments: unknown; requestId: string }> = [];
  const adapter = adapterWith({
    transport: "windows-named-pipe",
    async invoke(input) {
      received.push(input);
      return { command: input.command };
    },
  });
  const cases = [
    { name: "namimail_accounts_list", command: "accounts.list", arguments: {} },
    { name: "namimail_folders_list", command: "folders.list", arguments: { accountId: "account-001" } },
    {
      name: "namimail_messages_list",
      command: "messages.list",
      arguments: {
        mailbox: "INBOX",
        limit: 5,
        after: "2026-07-01T00:00:00Z",
        before: "2026-07-02T00:00:00Z",
        unread: true,
        flagged: false,
        sender: "billing@example.com",
        cursor: "page-002",
      },
    },
    {
      name: "namimail_messages_search",
      command: "messages.search",
      arguments: { query: "invoice" },
    },
    {
      name: "namimail_messages_search",
      command: "messages.search",
      arguments: {
        query: "invoice",
        accountId: "account-001",
        mailbox: "INBOX",
        subject: "July",
        hasAttachments: true,
        after: "2026-07-01T00:00:00Z",
        limit: 5,
        cursor: "20",
      },
    },
    { name: "namimail_message_get", command: "messages.get", arguments: { messageId: "message-001" } },
    {
      name: "namimail_messages_batch_get",
      command: "messages.batch_get",
      arguments: { messageIds: ["message-001", "message-002"] },
    },
    { name: "namimail_threads_get", command: "threads.get", arguments: { threadId: "thread-001" } },
    { name: "namimail_attachments_list", command: "attachments.list", arguments: { messageId: "message-001" } },
    { name: "namimail_draft_create", command: "mail.draft.create", arguments: { accountId: "account-001", to: [{ address: "billing@example.com" }], subject: "Invoice", text: "Body text" } },
    { name: "namimail_draft_update", command: "mail.draft.update", arguments: { accountId: "account-001", draftId: "draft-001", to: [{ address: "billing@example.com" }], subject: "Invoice", text: "Updated body" } },
    { name: "namimail_draft_delete", command: "mail.draft.delete", arguments: { accountId: "account-001", draftId: "draft-001" } },
    { name: "namimail_messages_move", command: "messages.move", arguments: { messageId: "message-001", target: "trash" } },
    // An explicit folder reaches the same command: the archive/trash shortcuts
    // are not the whole surface any more.
    { name: "namimail_messages_move", command: "messages.move", arguments: { messageId: "message-001", folder: "Projects/2026" } },
    { name: "namimail_messages_set_flag", command: "messages.set-flag", arguments: { messageId: "message-001", flag: "seen", value: true } },
    { name: "namimail_messages_send", command: "messages.send", arguments: { accountId: "account-001", to: [{ address: "billing@example.com" }], subject: "Invoice", text: "Body text" } },
    { name: "namimail_mail_reply", command: "mail.reply", arguments: { accountId: "account-001", messageId: "message-001", text: "Reply body" } },
  ];

  for (const entry of cases) {
    const result = await adapter.callTool({ name: entry.name, arguments: entry.arguments });
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.success, true);
    assert.deepEqual(result.structuredContent.data, { command: entry.command });
  }
  assert.deepEqual(received, cases.map((entry) => ({
    command: entry.command,
    arguments: entry.arguments,
    requestId,
  })));
});

test("MCP rejects obsolete tools and malformed External Mail v1 inputs before broker invocation", async () => {
  let calls = 0;
  const adapter = adapterWith({
    transport: "windows-named-pipe",
    async invoke() {
      calls += 1;
      return null;
    },
  });
  const failures = [
    // Free-text search IS available; semantic search is deliberately not part
    // of the v1 surface, so an unknown name still fails closed.
    { name: "namimail_messages_semantic_search", arguments: {}, code: "TOOL_NOT_FOUND" },
    { name: "namimail_accounts_list", arguments: { unexpected: true }, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_accounts_list", arguments: null, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_folders_list", arguments: {}, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_message_get", arguments: {}, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_batch_get", arguments: {}, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_batch_get", arguments: { messageIds: [] }, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_threads_get", arguments: {}, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_attachments_list", arguments: {}, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_list", arguments: { after: "tomorrow" }, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_list", arguments: { after: "2026-07-02T00:00:00Z", before: "2026-07-01T00:00:00Z" }, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_list", arguments: [], code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_search", arguments: {}, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_search", arguments: { query: "invoice", limit: 21 }, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_search", arguments: { query: "invoice", unexpected: true }, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_draft_create", arguments: {}, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_send", arguments: { accountId: "account-001" }, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_move", arguments: { messageId: "message-001", target: "delete" }, code: "TOOL_INPUT_INVALID" },
    // A move needs exactly one destination: neither leaves it undefined, both
    // leaves the intent ambiguous.
    { name: "namimail_messages_move", arguments: { messageId: "message-001" }, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_move", arguments: { messageId: "message-001", target: "archive", folder: "Projects" }, code: "TOOL_INPUT_INVALID" },
    { name: "namimail_messages_set_flag", arguments: { messageId: "message-001", flag: "seen", value: "yes" }, code: "TOOL_INPUT_INVALID" },
  ];
  for (const failure of failures) {
    const result = await adapter.callTool(failure);
    assert.equal(result.structuredContent.success, false);
    assert.equal(result.structuredContent.error?.code, failure.code);
  }
  assert.equal(calls, 0);

  const insecure = adapterWith({
    transport: "loopback-http" as never,
    async invoke() {
      calls += 1;
      return null;
    },
  });
  const transportFailure = await insecure.callTool({ name: "namimail_accounts_list", arguments: {} });
  assert.equal(transportFailure.structuredContent.error?.code, "BROKER_SECURITY_UNAVAILABLE");
  assert.equal(calls, 0);
});

test("MCP stdio session requires initialization, lists read and write tools, and rejects resources", async () => {
  const adapter = adapterWith({
    transport: "windows-named-pipe",
    async invoke() { return { accounts: [] }; },
  });
  const session = new NamiMailMcpStdioSession({
    mcpProtocolVersion,
    serverInfo: { name: "NamiMail", version: "0.2.3" },
    toolAdapter: adapter,
  });

  const beforeInitialize = await session.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(beforeInitialize?.error?.code, -32002);

  const initialized = await session.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { protocolVersion: mcpProtocolVersion },
  });
  assert.equal((initialized?.result as { protocolVersion: string }).protocolVersion, mcpProtocolVersion);
  assert.equal(await session.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);

  const listed = await session.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.deepEqual(
    ((listed?.result as { tools: Array<{ name: string }> }).tools).map((tool) => tool.name),
    expectedToolNames,
  );
  const resources = await session.handle({ jsonrpc: "2.0", id: 4, method: "resources/list" });
  assert.equal(resources?.error?.code, -32601);

  const call = await session.handle({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "namimail_accounts_list", arguments: {} },
  });
  const callResult = call?.result as { structuredContent: { success: boolean } };
  assert.equal(callResult.structuredContent.success, true);
});

test("MCP never runs an uncorrelated tool call or answers a notification", async () => {
  let calls = 0;
  const session = new NamiMailMcpStdioSession({
    mcpProtocolVersion,
    serverInfo: { name: "NamiMail", version: "0.7.0" },
    toolAdapter: adapterWith({ transport: "windows-named-pipe", async invoke() { calls++; return null; } }),
  });
  const init = { jsonrpc: "2.0", method: "initialize", params: { protocolVersion: mcpProtocolVersion } };
  assert.equal(await session.handle(init), undefined);
  assert.equal((await session.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }))?.error?.code, -32002);
  await session.handle({ ...init, id: 2 });
  const call = { jsonrpc: "2.0", method: "tools/call", params: {
    name: "namimail_draft_delete", arguments: { accountId: "account-1", draftId: "draft-1" },
  } };
  assert.equal(await session.handle(call), undefined);
  assert.equal((await session.handle({ ...call, id: null }))?.error?.code, -32600);
  assert.equal(calls, 0);
  await session.handle({ ...call, id: 0 });
  assert.equal(calls, 1);
});

test("MCP stdio writes only JSON-RPC responses to stdout", async () => {
  const adapter = adapterWith({
    transport: "windows-named-pipe",
    async invoke() { return null; },
  });
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  await runNamiMailMcpStdio({
    mcpProtocolVersion,
    serverInfo: { name: "NamiMail", version: "0.2.3" },
    toolAdapter: adapter,
    input: Readable.from([
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: mcpProtocolVersion } })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
    ]),
    output,
  });
  const lines = Buffer.concat(chunks).toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as { jsonrpc: string; id: number });
  assert.deepEqual(lines.map((line) => line.id), [1, 2]);
  assert.equal(lines.every((line) => line.jsonrpc === "2.0"), true);
});

test("MCP handles ping and queued cancellation while the broker is busy without parallel invocations", async () => {
  const commands: string[] = [];
  const replies: (string | number)[] = [];
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const adapter = adapterWith({
    transport: "windows-named-pipe",
    async invoke(request) {
      commands.push(request.command);
      if (commands.length === 1) await blocked;
      return null;
    },
  });
  const output = new PassThrough();
  output.on("data", (chunk: Buffer) => replies.push(JSON.parse(chunk.toString()).id));
  const input = Readable.from([
    { id: 1, method: "initialize", params: { protocolVersion: mcpProtocolVersion } },
    { id: 2, method: "tools/call", params: { name: "namimail_accounts_list" } },
    { id: "3", method: "tools/call", params: { name: "namimail_draft_delete", arguments: { accountId: "a", draftId: "d" } } },
    { id: 3, method: "tools/call", params: { name: "namimail_folders_list", arguments: { accountId: "a" } } },
    { method: "notifications/cancelled", params: { requestId: "3" } },
    { id: 4, method: "ping" },
  ].map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`));
  const running = runNamiMailMcpStdio({
    mcpProtocolVersion, serverInfo: { name: "NamiMail", version: "test" }, toolAdapter: adapter, input, output,
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(commands, ["accounts.list"]);
    assert.deepEqual(replies, [1, 4]);
  } finally {
    release();
    await running;
  }
  assert.deepEqual(commands, ["accounts.list", "folders.list"]);
  assert.deepEqual(replies, [1, 4, 2, 3]);
});

test("MCP suppresses late replies after dispatch and never duplicates a broker operation", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const session = new NamiMailMcpStdioSession({
    mcpProtocolVersion, serverInfo: { name: "NamiMail", version: "test" },
    toolAdapter: adapterWith({
      transport: "windows-named-pipe",
      async invoke() { calls += 1; await blocked; return null; },
    }),
  });
  await session.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: mcpProtocolVersion } });
  const request = { jsonrpc: "2.0", id: "busy", method: "tools/call", params: { name: "namimail_accounts_list" } };
  const inFlight = session.handle(request);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    const duplicate = await session.handle(request);
    assert.equal(duplicate?.error?.code, -32600);
    assert.equal(duplicate?.id, null);
    await session.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: request.id } });
  } finally {
    release();
  }
  assert.equal(await inFlight, undefined);
  assert.equal(calls, 1);
  assert.equal((await session.handle({ ...request, id: "next" }))?.id, "next");
  assert.equal(calls, 2);
});

test("MCP limits the waiting queue and admits calls after it drains", async () => {
  const session = new NamiMailMcpStdioSession({
    mcpProtocolVersion, serverInfo: { name: "NamiMail", version: "test" },
    toolAdapter: adapterWith({ transport: "windows-named-pipe", async invoke() { return null; } }),
  });
  await session.handle({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: mcpProtocolVersion } });
  const call = (id: number) => session.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "namimail_accounts_list" } });
  const requests = Array.from({ length: 32 }, (_, index) => call(index + 1));
  assert.equal((await call(33))?.error?.code, -32000);
  assert.ok((await Promise.all(requests)).every((reply) => reply?.result));
  assert.ok((await call(34))?.result);
});

test("MCP accepts notifications/cancelled without error or response", async () => {
  const adapter = adapterWith({
    transport: "windows-named-pipe",
    async invoke() { return null; },
  });
  const session = new NamiMailMcpStdioSession({
    mcpProtocolVersion,
    serverInfo: { name: "NamiMail", version: "0.3.0" },
    toolAdapter: adapter,
  });
  // Before initialize: notification should still be accepted (notifications
  // are not requests, so the initialization gate does not reject them).
  const beforeInit = await session.handle({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: "123e4567-e89b-12d3-a456-426614174004" },
  });
  assert.equal(beforeInit, undefined, "notifications/cancelled must not produce a response before initialize");

  // A cancellation that names no pending request is also a no-op.
  await session.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: mcpProtocolVersion } });
  const afterInit = await session.handle({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: "123e4567-e89b-12d3-a456-426614174004" },
  });
  assert.equal(afterInit, undefined, "notifications/cancelled must not produce a response after initialize");
});

test("MCP accepts logging/setLevel as a no-op acknowledgement", async () => {
  const adapter = adapterWith({
    transport: "windows-named-pipe",
    async invoke() { return null; },
  });
  const session = new NamiMailMcpStdioSession({
    mcpProtocolVersion,
    serverInfo: { name: "NamiMail", version: "0.3.0" },
    toolAdapter: adapter,
  });
  // Before initialize: should be rejected with UNAUTHORIZED.
  const beforeInit = await session.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "logging/setLevel",
    params: { level: "info" },
  });
  assert.equal(beforeInit?.error?.code, -32002);

  // After initialize: should return an empty success response.
  await session.handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: mcpProtocolVersion } });
  const result = await session.handle({
    jsonrpc: "2.0",
    id: 3,
    method: "logging/setLevel",
    params: { level: "debug" },
  });
  assert.deepEqual(result?.result, {});
  assert.equal(result?.error, undefined);
});

test("MCP negotiate protocol version across supported revisions and reject unknown ones", async () => {
  const adapter = adapterWith({
    transport: "windows-named-pipe",
    async invoke() { return null; },
  });
  const session = new NamiMailMcpStdioSession({
    mcpProtocolVersion,
    serverInfo: { name: "NamiMail", version: "0.3.0" },
    toolAdapter: adapter,
  });
  for (const supported of ["2025-03-26", "2025-06-18"]) {
    const response = await session.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: supported },
    });
    const result = response?.result as { protocolVersion: string; capabilities: { tools?: unknown; logging?: unknown } } | undefined;
    assert.equal(result?.protocolVersion, supported, "initialize must echo the negotiated client version");
    assert.ok(result?.capabilities?.tools, "initialize must advertise the tools capability");
    assert.ok(result?.capabilities?.logging, "initialize must advertise the logging capability it accepts");
  }
  const rejected = await session.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  assert.equal(rejected?.error?.code, -32602);
  assert.deepEqual(rejected?.error?.data, { code: "VERSION_MISMATCH" });
});

test("MCP stdio session refuses a JSON-RPC request nested past the shared JSON depth budget", async () => {
  const adapter = adapterWith({
    transport: "windows-named-pipe",
    async invoke() { return null; },
  });
  const session = new NamiMailMcpStdioSession({
    mcpProtocolVersion,
    serverInfo: { name: "NamiMail", version: "0.2.3" },
    toolAdapter: adapter,
  });
  // Built by string repetition and parsed, never by JSON.stringify of a deep
  // object: the engine's serializer is the recursive walk being guarded.
  const nested = (levels: number): unknown =>
    JSON.parse(`${'{"nested":'.repeat(levels)}"leaf"${"}".repeat(levels)}`);
  await session.handle({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: mcpProtocolVersion } });

  // Ordinary traffic is untouched by the budget.
  const accepted = await session.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "namimail_accounts_list", arguments: {} },
  });
  assert.equal((accepted?.result as { structuredContent: { success: boolean } }).structuredContent.success, true);

  // The guard has to answer this rather than recurse: an exception here would
  // escape the line handler as an uncaughtException.
  const refused = await session.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "namimail_accounts_list", arguments: { filter: nested(50_000) } },
  });
  assert.equal(refused?.error?.code, -32600);
  assert.equal(refused?.id, null);
});
