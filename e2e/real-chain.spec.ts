import { expect, test, type Page } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";

/**
 * Real-chain smoke: renderer -> vite proxy -> Fastify -> SQLite.
 *
 * Every other spec in this directory boots `/?demo=1`, where `isDemo`
 * short-circuits each load in App.tsx and substitutes fixture data. That is the
 * right trade for UI work, but it means the request path itself — proxy target,
 * token-less Host allowlist, DTO shape, error mapping, payload decryption — had
 * no browser-level coverage at all. A past regression took this exact route:
 * `npm run dev` returned 403 on every /api call while 870 unit tests stayed
 * green, because the tests injected the app and never opened a socket.
 *
 * So this spec asserts the seam rather than the styling: it must render data it
 * can only have gotten from the server, and it must not render data it could
 * only have gotten from the demo fixtures.
 */

/** The fixture server, which Playwright started for this run. */
const API = "http://127.0.0.1:3199";

/** Reads a JSON endpoint from the fixture server, outside the browser. */
async function api<T>(path: string): Promise<T> {
  const response = await fetch(`${API}${path}`);
  expect(response.ok, `GET ${path} -> ${response.status}`).toBe(true);
  return (await response.json()) as T;
}

type Stats = { messages: number; unread: number };
type Account = { id: string; email: string; providerName: string };
type Message = { id: string; subject: string; seen: boolean; flagged: boolean; hasAttachments: boolean; snippet: string; textBody: string };
type MessagePage = { items: Message[]; total: number; nextCursor: string | null };

async function readFolderPages(folder = "INBOX"): Promise<Message[][]> {
  const query = new URLSearchParams({ folder, pageSize: "100" });
  const pages: Message[][] = [];
  for (;;) {
    const { items, nextCursor } = await api<MessagePage>(`/api/messages?${query}`);
    pages.push(items);
    if (!nextCursor) return pages;
    query.set("cursor", nextCursor);
  }
}

async function stagePendingReadControl(): Promise<void> {
  const [{ openDatabase }, { loadOrCreateMasterKey }] = await Promise.all([
    import("../apps/server/dist/db.js"),
    import("../apps/server/dist/crypto.js"),
  ]);
  const fixtureDir = resolve("data/e2e-real");
  const key = loadOrCreateMasterKey(resolve(fixtureDir, "master.key"));
  const db = openDatabase(resolve(fixtureDir, "nami-mail.db"), { encryptionKey: key });
  try {
    const updated = db.prepare(`
      UPDATE messages SET pending_flags_base_json = flags_json, pending_flags_push = 1,
        flags_json = json_insert(flags_json, '$[#]', '\\Seen')
      WHERE id = 'e2e-attachment-102'
    `).run();
    expect(updated.changes).toBe(1);
  } finally {
    db.close();
    key.fill(0);
  }
}

async function expectBatchSettled(result: { jobId: string | null; updated: number; failed: number }, updated: number): Promise<void> {
  expect(result).toMatchObject({ jobId: expect.any(String), updated, failed: 0 });
  await expect.poll(async () => (await api<{ job: unknown }>(`/api/batch-jobs/${result.jobId}`)).job)
    .toMatchObject({ status: "completed", updated, failed: 0 });
}

/**
 * Opens the app the way a user does — no `?demo=1` — and waits for the first
 * server-backed list. The first-run translation-terms gate is real state on a
 * fresh database, so it has to be dismissed exactly as a user would.
 */
async function bootRealApp(page: Page, url = "/"): Promise<void> {
  await page.goto(url);
  await expect(page.locator("#nami-splash")).toBeHidden({ timeout: 30_000 });
  const terms = page.locator(".translation-terms-card");
  if (await terms.isVisible().catch(() => false)) {
    await terms.locator(".primary-button").click();
  }
  await expect(page.locator(".message-item").first()).toBeVisible({ timeout: 30_000 });
}

/** The fixture message this spec opens: its HTML body carries a remote image. */
const TRACKING_SUBJECT = "含远程图片的邮件";

function verificationFixture(messageId: string, incarnation: string, uidValidity: string) {
  return {
    messageId,
    mailbox: "INBOX",
    uid: 9001,
    uidValidity,
    incarnation,
    subject: TRACKING_SUBJECT,
    fromName: "示例发件人",
    fromAddress: "login@example.test",
    code: "483926",
    source: "body",
    excerpt: "你的登录验证码是 483926。",
    junk: true,
    expiresAt: Date.now() + 60_000,
  };
}

/**
 * The list DTO deliberately omits `html_body` (a row is not a body), so the
 * fixture is located by the subject it does expose and opened through the UI,
 * which is the path that fetches and decrypts the real payload.
 */
async function trackingPixelMessage(): Promise<string> {
  const listed = await api<{ items: Message[] }>("/api/messages?pageSize=100");
  const row = listed.items.find((message) => message.subject === TRACKING_SUBJECT);
  expect(row, `fixture message "${TRACKING_SUBJECT}" is missing from the server list`).toBeTruthy();
  return row!.id;
}

test.describe("real chain (no demo fixtures)", () => {
  test("desktop Agent receives a streamed answer after using a local MCP tool at 840x520", async ({ page, request }) => {
    // Only the provider is scripted. The real client must discover the child
    // process, call its advertised tool and return its result on the next turn.
    const sums: number[] = [];
    const chatToolCounts: number[] = [];
    const chatQuestion = "请用普通对话回复一句问候";
    let requestedTool = false;
    const model = createServer(async (req, res) => {
      if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) body += chunk;
      const turn = JSON.parse(body) as {
        stream?: boolean;
        tools?: { function: { name: string } }[];
        messages: { role: string; tool_call_id?: string; content: string }[];
      };
      if (!turn.stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "本地计算" }, finish_reason: "stop" }] }));
      }
      const name = turn.tools?.find((tool) => /^mcp-server-.*_add$/.test(tool.function.name))?.function.name;
      const result = turn.messages.find((message) => message.role === "tool" && message.tool_call_id === "fixture-add");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const emit = (delta: object, finish: string | null = null) => {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };
      if (turn.messages.at(-1)?.content.includes(chatQuestion)) {
        chatToolCounts.push(turn.tools?.length ?? 0);
        emit({ role: "assistant", content: "你好，普通对话已收到。" });
        emit({}, "stop");
      } else if (!requestedTool && name && !result) {
        requestedTool = true;
        emit({ role: "assistant", tool_calls: [{
          index: 0, id: "fixture-add", type: "function", function: { name, arguments: JSON.stringify({ a: 53, b: 50 }) },
        }] });
        emit({}, "tool_calls");
      } else {
        const output = result && JSON.parse(result.content);
        const sum = output?.ok && output.data?.structuredContent?.sum;
        if (typeof sum === "number") sums.push(sum);
        emit({ role: "assistant", content: "本地工具计算结果为 " });
        emit({ content: String(sum) });
        emit({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    });
    const created: string[] = [];
    let originalAccessLevel: string | undefined;
    const create = async (resource: string, data: object) => {
      const url = `${API}/api/agent/${resource}`;
      const response = await request.post(url, { data });
      expect(response.status()).toBe(201);
      const { id } = await response.json() as { id: string };
      created.push(`${url}/${id}`);
      return id;
    };
    try {
      // Third-party MCP tools always require confirmation even when they
      // declare readOnlyHint=true, and this browser-only harness has no
      // Electron confirmation bridge. Grant full-access for this test only
      // and restore the prior setting in finally.
      originalAccessLevel = (await api<{ agentAccessLevel: string }>("/api/settings")).agentAccessLevel;
      const elevate = await request.patch(`${API}/api/settings`, { data: { agentAccessLevel: "full-access" } });
      expect(elevate.ok()).toBe(true);
      model.listen(0, "127.0.0.1");
      await once(model, "listening");
      const address = model.address();
      if (!address || typeof address === "string") throw new Error("Local test provider has no port");
      const providerId = await create("providers", {
        label: "本地测试模型", kind: "ollama", model: "fixture", endpoint: `http://127.0.0.1:${address.port}/v1`,
        timeoutMs: 10_000, allowCloudMailContent: false, contextWindowTokens: 131_072, makeDefault: true,
      });
      const serverId = await create("mcp-servers", {
        label: "本地计算", command: process.execPath, args: [resolve("apps/server/tests/fixtures/mock-mcp-server.mjs")],
        timeoutMs: 5_000, enabled: true,
      });
      const check = await request.post(`${API}/api/agent/mcp-servers/${serverId}/check`, { data: {} });
      expect(await check.json()).toMatchObject({ toolNames: expect.arrayContaining(["add"]) });
      // The real-chain database can retain older chats across test runs.
      const title = `本地计算测试 ${address.port}`;
      await create("conversations", { title, providerId });
      await page.setViewportSize({ width: 840, height: 520 });
      await bootRealApp(page, "/?desktop=1&platform=win32");
      await page.locator(".agent-launch-button").first().click();
      await expect(page.locator(".agent-conversation-title h1")).toHaveText(title);
      const composer = page.locator("#agent-composer");
      await expect(composer).toBeEnabled();
      await composer.fill("用本地计算工具求 53 和 50 的和");
      await page.locator(".agent-send-button").click();
      await expect.poll(() => sums).toEqual([103]);
      await expect(page.locator(".agent-transcript")).toContainText("本地工具计算结果为 103");
      await expect(page.locator(".agent-tool-card.completed strong").filter({ hasText: /^add$/ })).toHaveCount(1);
      await expect(composer).toBeInViewport();
      const send = page.locator(".agent-send-button:not(.stop)");
      await expect(send).toBeInViewport();

      // Chat mode must not inherit any tools from the preceding Agent turn.
      await page.getByRole("button", { name: "普通对话", exact: true }).click();
      await composer.fill(chatQuestion);
      await send.click();
      await expect(page.locator(".agent-transcript")).toContainText("你好，普通对话已收到。");
      expect(chatToolCounts).toEqual([0]);
      expect(sums).toEqual([103]);
    } finally {
      model.close();
      model.closeAllConnections();
      for (const url of created.reverse()) await request.delete(url);
      if (originalAccessLevel !== undefined) {
        await request.patch(`${API}/api/settings`, { data: { agentAccessLevel: originalAccessLevel } });
      }
    }
  });

  test("oldest-first pagination starts globally at the oldest row and continues without gaps", async ({ page }) => {
    const expected = (await readFolderPages()).flat().reverse().map(({ id }) => id);
    expect(expected.length).toBeGreaterThan(100);
    await bootRealApp(page);

    const list = page.locator(".message-list");
    const row = (index: number) => list.locator(`[data-index="${index}"][data-message-id]`);
    await expect(row(0)).toHaveAttribute("data-message-id", expected.at(-1)!);
    const filter = page.getByRole("button", { name: "排序与筛选" });
    await filter.click();
    const firstResponse = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/messages" && url.searchParams.get("order") === "oldest" && !url.searchParams.has("cursor");
    });
    await page.getByRole("menuitemradio", { name: "最早优先" }).click();
    await page.keyboard.press("Escape");
    const firstPage: MessagePage = await (await firstResponse).json();
    expect(firstPage.items.map(({ id }) => id)).toEqual(expected.slice(0, 100));
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    await expect(row(0)).toHaveAttribute("data-message-id", expected[0]);
    await expect(list).not.toHaveAttribute("aria-busy", "true");

    const nextResponse = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/messages" && url.searchParams.get("cursor") === firstPage.nextCursor;
    });
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    const response = await nextResponse;
    expect(new URL(response.url()).searchParams.get("order")).toBe("oldest");
    const nextPage: MessagePage = await response.json();
    expect(nextPage.items.map(({ id }) => id)).toEqual(expected.slice(100, 200));
    await expect(row(99)).toHaveAttribute("data-message-id", expected[99]);
    await expect(row(100)).toHaveAttribute("data-message-id", expected[100]);

    await filter.click();
    await page.getByRole("menuitemradio", { name: "最新优先" }).click();
    await page.keyboard.press("Escape");
    await expect(row(0)).toHaveAttribute("data-message-id", expected.at(-1)!);
  });
  test("renders the seeded account and server-backed message list", async ({ page }) => {
    const stats = await api<Stats>("/api/stats");
    const accounts = await api<Account[]>("/api/accounts");
    expect(accounts.length).toBeGreaterThan(0);

    await bootRealApp(page);

    // The list must reflect the server's own totals. `stats.messages` is only
    // knowable over HTTP, so this is the assertion that fails if the UI quietly
    // falls back to demo data.
    await expect(page.locator(".message-count")).toHaveText(String(stats.messages), { timeout: 30_000 });

    // The seeded account exists only in the database. Its address is the
    // button's accessible name rather than its visible text, which shows the
    // row carries the real address and not a placeholder.
    await expect(page.getByRole("button", { name: accounts[0].email })).toBeVisible();
    // ...and so does a subject the demo fixtures do not use.
    await expect(page.getByText("含远程图片的邮件").first()).toBeVisible();
  });

  test("decrypts and renders a stored HTML body", async ({ page }) => {
    await trackingPixelMessage();
    await bootRealApp(page);
    await page.getByText(TRACKING_SUBJECT).first().click();

    // The body text lives inside the encrypted payload, so seeing it proves the
    // read path fetched and decrypted with the fixture's master key.
    await expect(page.locator(".mail-html")).toContainText("附件中的文档请在本周五前完成评审。");
  });

  test("clears a view-wide selection when a sync event arrives during navigation", async ({ page }) => {
    await page.addInitScript(() => {
      const NativeEventSource = window.EventSource;
      window.EventSource = class extends NativeEventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          if (url === "/api/events") window.addEventListener("test:mail-synced", () => {
            if (this.readyState !== NativeEventSource.CLOSED) this.dispatchEvent(new Event("mail.synced"));
          }, { once: true });
        }
      };
    });
    await bootRealApp(page);
    const list = page.locator(".message-list");
    const views = page.getByRole("navigation", { name: "邮件视图" });
    await views.getByRole("button", { name: /^未读/ }).click();
    await expect(list).not.toHaveAttribute("aria-busy", "true");
    await page.getByRole("button", { name: "选择", exact: true }).click();
    const selection = page.locator(".selection-toolbar");
    await selection.getByRole("button", { name: "全选", exact: true }).click();
    await expect(selection.getByRole("button", { name: /匹配当前视图/ })).toBeVisible();

    let releaseNavigation = () => {};
    const navigationHeld = new Promise<void>((resolve) => { releaseNavigation = resolve; });
    let signalNavigation = () => {};
    const navigationStarted = new Promise<void>((resolve) => { signalNavigation = resolve; });
    let inboxLoads = 0;
    await page.route(/\/api\/messages\?/, (route) => {
      const query = new URL(route.request().url()).searchParams;
      if (query.has("unread") || query.has("cursor") || ++inboxLoads > 1) return route.continue();
      signalNavigation();
      return navigationHeld.then(() => route.continue());
    });
    try {
      await views.getByRole("button", { name: /^收件箱/ }).click();
      await navigationStarted;
      await page.evaluate(() => window.dispatchEvent(new Event("test:mail-synced")));
      await expect(page.getByRole("button", { name: "选择", exact: true })).toBeDisabled();
      await expect(selection).toHaveAttribute("aria-hidden", "true");
    } finally {
      releaseNavigation();
    }
    await expect(list).not.toHaveAttribute("aria-busy", "true");
    await expect.poll(() => inboxLoads).toBeGreaterThanOrEqual(2);
    await expect(selection.locator(".selection-count")).toHaveText("0 封已选");
    await expect(page.getByRole("button", { name: "选择", exact: true })).toBeEnabled();
  });

  test("never requests a remote mail image directly", async ({ page }) => {
    await trackingPixelMessage();

    // Record every outbound request so a direct fetch to the sender's host is
    // observable. `.invalid` never resolves, so without the rewrite the image
    // would fail — silently, and only visible here.
    //
    // Matched on the origin, not on a substring: a proxied request carries the
    // sender's host percent-encoded inside its own query string, so a substring
    // test would flag the very request that proves the defence works.
    const directRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith("https://tracker.invalid")) directRequests.push(request.url());
    });

    await bootRealApp(page);
    await page.getByText(TRACKING_SUBJECT).first().click();
    await expect(page.locator(".mail-html")).toBeVisible();
    // Give any direct image fetch a chance to be issued before asserting.
    await page.waitForTimeout(1_000);

    const renderedSrc = await page.locator(".mail-html img").first().getAttribute("src");
    expect(renderedSrc, "remote images must be blocked before permission").toMatch(/^data:image\/gif/);
    await page.getByRole("button", { name: "仅加载这封邮件" }).click();
    await expect(page.locator(".mail-html img").first()).toHaveAttribute("src", /\/api\/images\/proxy\?url=.*messageId=/);

    expect(directRequests, "the renderer fetched the sender's image host directly").toEqual([]);
  });

  test("finds attachment filenames in the encrypted mailbox across pages", async ({ page }) => {
    await bootRealApp(page);
    await page.getByRole("button", { name: "搜索邮件", exact: true }).click();
    await page.locator("#mail-search").fill("REPORT.pdf");
    await expect(page.locator(".message-count")).toHaveText("102");
    const list = page.locator(".message-list");
    await expect(list.locator(".message-snippet mark").first()).toHaveText("report.pdf");
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect(list.locator('[data-message-id="e2e-attachment-102"] .message-snippet mark')).toHaveText("report.pdf");
  });

  test("shows server search hits beyond the preview when filtering for attachments", async ({ page }) => {
    const searchTerm = "body-only-attachment-match";
    const unfiltered = await api<MessagePage>(`/api/messages?q=${searchTerm}`);
    expect(unfiltered.items.map((message) => message.id)).toEqual(["e2e-attachment-1", "e2e-inline-image"]);

    await bootRealApp(page);
    await page.getByRole("button", { name: "排序与筛选" }).click();
    await page.getByRole("menuitemradio", { name: "仅带附件" }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "搜索邮件", exact: true }).click();
    const [searched] = await Promise.all([
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/messages" && url.searchParams.get("q") === searchTerm
          && url.searchParams.get("attachmentsOnly") === "1";
      }),
      page.getByRole("textbox", { name: "搜索邮件", exact: true }).fill(searchTerm),
    ]);
    expect(searched.ok()).toBe(true);
    const { items, total }: MessagePage = await searched.json();
    expect(total).toBe(1);
    expect(items).toMatchObject([{ id: "e2e-attachment-1" }]);
    expect(items[0].snippet + items[0].textBody).not.toContain(searchTerm);
    await expect(page.locator(".message-count")).toHaveText("1");
    await expect(page.locator(".message-list").getByText("附件筛选样本 #1", { exact: true })).toBeVisible();
    await expect(page.locator(".message-list").getByText("仅含正文内嵌图片的邮件", { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "排序与筛选" }).click();
    const oldestResponse = page.waitForResponse((response) => {
      const params = new URL(response.url()).searchParams;
      return params.get("q") === searchTerm && params.get("order") === "oldest";
    });
    await page.getByRole("menuitemradio", { name: "最早优先" }).click();
    await page.keyboard.press("Escape");
    await oldestResponse;
    await expect(page.locator(".message-list")).not.toHaveAttribute("aria-busy", "true");
    await expect(page.locator(".message-list").getByText("附件筛选样本 #1", { exact: true })).toBeVisible();
  });

  test("shows verification context and opens an original outside the list filter", async ({ page }) => {
    const messageId = await trackingPixelMessage();
    const detail = await api<{ sentAt: string }>(`/api/messages/${messageId}`);
    const copied: string[] = [];
    await page.exposeFunction("recordVerificationClipboard", (value: string) => { copied.push(value); });
    await page.addInitScript(() => {
      const testWindow = window as Window & { recordVerificationClipboard: (text: string) => Promise<void> };
      Object.defineProperty(navigator, "clipboard", { value: { writeText: testWindow.recordVerificationClipboard } });
    });
    // Server integration covers detection at IMAP sync. Here inject only the
    // notice and use the real reader and filter when opening the linked mail.
    await page.route("**/api/mail/verification-notices", (route) => route.fulfill({ json: { items: [verificationFixture(messageId, detail.sentAt, "1")] } }));
    await bootRealApp(page);
    const notice = page.getByRole("article", { name: "邮件验证码" });
    await expect(notice).toContainText("垃圾邮件");
    await expect(notice).toContainText("login@example.test");
    await expect(notice).toContainText("你的登录验证码是 483926。");
    const viewport = page.viewportSize()!;
    await expect.poll(async () => {
      const box = await notice.boundingBox();
      return Boolean(box && box.x >= viewport.width / 2 && box.y + box.height >= viewport.height - 50);
    }).toBe(true);
    expect(copied).toEqual([]);
    const copyButton = notice.locator(".copy-button");
    await expect(copyButton).toHaveAccessibleName("复制 483926");
    await copyButton.click();
    await expect(copyButton).toHaveAccessibleName("已复制");
    await expect(copyButton.locator(".copy-button-icon .lucide-check")).toHaveCSS("opacity", "1");
    expect(copied).toEqual(["483926"]);
    await expect(copyButton.locator(".copy-button-icon .lucide-copy")).toHaveCSS("opacity", "1");
    await expect(copyButton).toHaveAccessibleName("复制 483926");

    await page.getByRole("button", { name: "排序与筛选" }).click();
    await page.getByRole("menuitemradio", { name: "仅带附件" }).click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".message-count")).toHaveText("102");
    await notice.getByRole("button", { name: "查看原邮件" }).click();
    await expect(page.locator(".mail-reader").getByRole("heading", { name: TRACKING_SUBJECT })).toBeVisible();
    await expect(page.locator(".message-list").getByText(TRACKING_SUBJECT, { exact: true })).toHaveCount(0);
  });

  test("refuses the open action on a verification card from a stale mailbox generation", async ({ page }) => {
    const messageId = await trackingPixelMessage();
    const detail = await api<{ sentAt: string }>(`/api/messages/${messageId}`);
    await page.route("**/api/mail/verification-notices", (route) => route.fulfill({ json: { items: [verificationFixture(messageId, detail.sentAt, "2")] } }));
    await bootRealApp(page);
    const notice = page.getByRole("article", { name: "邮件验证码" });
    const [opened] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === `/api/messages/${messageId}`),
      notice.getByRole("button", { name: "查看原邮件" }).click(),
    ]);
    expect(new URL(opened.url()).searchParams.get("noticeUidValidity")).toBe("2");
    expect(opened.status()).toBe(404);
    await expect(page.getByRole("alert").filter({ hasText: "此提醒对应的邮件已变更或移除。" })).toBeVisible();
    await expect(page.locator(".mail-reader").getByRole("heading", { name: TRACKING_SUBJECT })).toHaveCount(0);
  });

  test("counts and stars only attachment matches across unloaded pages", async ({ page }) => {
    const attachmentCount = 102;
    const before = await readFolderPages();
    expect(before[0]).toContainEqual(expect.objectContaining({
      id: "e2e-tracking-pixel", hasAttachments: false, flagged: false,
    }));
    expect(before.slice(1).flat()).toContainEqual(expect.objectContaining({
      id: "e2e-inline-image", hasAttachments: false, flagged: false,
    }));
    expect(before.flat().filter((message) => message.hasAttachments)).toHaveLength(attachmentCount);

    await bootRealApp(page);
    await page.getByRole("button", { name: "排序与筛选" }).click();
    const [filtered] = await Promise.all([
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/messages"
          && url.searchParams.get("attachmentsOnly") === "1"
          && !url.searchParams.has("cursor");
      }),
      page.getByRole("menuitemradio", { name: "仅带附件" }).click(),
    ]);
    await page.keyboard.press("Escape");
    expect(filtered.ok()).toBe(true);
    const firstPage: MessagePage = await filtered.json();
    expect(firstPage.total).toBe(attachmentCount);
    expect(firstPage.items).toHaveLength(100);
    expect(firstPage.items.every((message) => message.hasAttachments)).toBe(true);
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    await expect(page.locator(".message-count")).toHaveText(String(attachmentCount));
    const list = page.locator(".message-list");
    await expect(list.getByText("附件筛选样本 #1", { exact: true })).toBeVisible();
    await expect(list.getByText(TRACKING_SUBJECT)).toHaveCount(0);

    await page.getByRole("button", { name: "选择", exact: true }).click();
    const selection = page.locator(".selection-toolbar");
    await selection.getByRole("button", { name: "全选", exact: true }).click();
    await expect(selection.getByRole("button", { name: `选择全部 ${attachmentCount} 封（匹配当前视图）` })).toBeVisible();
    await expect(selection.locator(".selection-count")).toHaveText(`${attachmentCount} 封已选`);

    const [batch] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === "/api/batch-jobs" && response.request().method() === "POST"),
      selection.getByRole("button", { name: "添加星标" }).click(),
    ]);
    expect(batch.request().postDataJSON()).toMatchObject({
      kind: "flags", patch: { flagged: true }, query: { attachmentsOnly: true },
    });
    expect(batch.ok()).toBe(true);
    await expectBatchSettled(await batch.json(), attachmentCount);

    // The batch response follows the SQLite commit. Read every unfiltered page
    // to cover the offscreen matches and all messages outside the selection.
    const after = await readFolderPages();
    expect(after.flat().map(({ id, seen, flagged }) => ({ id, seen, flagged }))).toEqual(
      before.flat().map(({ id, seen, flagged, hasAttachments }) => ({ id, seen, flagged: flagged || hasAttachments })),
    );
  });

  test("moves only matching unread attachments across pages", async ({ page }) => {
    // Set the local/server disagreement after startup and before reading the view.
    await stagePendingReadControl();
    const before = (await readFolderPages()).flat();
    const matchingIds = before.filter((message) => !message.seen && message.hasAttachments).map((message) => message.id);
    const excluded = before.filter((message) => message.seen || !message.hasAttachments);
    const matches = matchingIds.length;
    expect(matches).toBe(101);
    expect(excluded).toContainEqual(expect.objectContaining({ id: "e2e-attachment-102", seen: true, hasAttachments: true }));

    await bootRealApp(page);
    await page.getByRole("navigation", { name: "邮件视图" }).getByRole("button", { name: /^未读/ }).click();
    await page.getByRole("button", { name: "排序与筛选" }).click();
    await page.getByRole("menuitemradio", { name: "仅带附件" }).click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".message-count")).toHaveText(String(matches));
    await page.getByRole("button", { name: "选择", exact: true }).click();
    const selection = page.locator(".selection-toolbar");
    await selection.getByRole("button", { name: "全选", exact: true }).click();
    await expect(selection.getByRole("button", { name: `选择全部 ${matches} 封（匹配当前视图）` })).toBeVisible();
    await selection.getByRole("button", { name: "移至废纸篓" }).click();
    const confirm = page.getByRole("alertdialog", { name: `将选中的 ${matches} 封邮件移至废纸篓？` });
    const [accepted] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === "/api/batch-jobs" && response.request().method() === "POST"),
      confirm.getByRole("button", { name: "移至废纸篓" }).click(),
    ]);
    expect(accepted.request().postDataJSON()).toMatchObject({ kind: "move", target: "trash", query: { unread: true, attachmentsOnly: true } });
    expect(accepted.ok()).toBe(true);
    await expectBatchSettled(await accepted.json(), matches);

    const afterById = new Map((await readFolderPages()).flat().map((message) => [message.id, message]));
    for (const { id, seen, flagged } of excluded) expect(afterById.get(id)).toMatchObject({ id, seen, flagged });
    const movedIds = (await readFolderPages("[Gmail]/Trash")).flat().map((message) => message.id);
    expect(new Set(movedIds)).toEqual(new Set(matchingIds));
  });
});
