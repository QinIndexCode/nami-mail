import { expect, test } from "@playwright/test";
import { bootDemo } from "./helpers";

test.describe("Nami Mail message interactions", () => {
  test("finds a file by name and clears an empty filter without losing the search or sort", async ({ page }) => {
    await bootDemo(page);
    await page.locator(".search-toggle").click();
    await page.locator("#mail-search").fill("july-review-notes.pdf");
    const rows = page.locator(".message-item");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Mira Studio");
    await expect(rows.locator(".message-snippet mark")).toHaveText("july-review-notes.pdf");
    const trigger = page.getByRole("button", { name: "排序与筛选", exact: true });
    await trigger.click();
    const menu = page.getByRole("menu", { name: "排序与筛选" });
    await page.keyboard.press("ArrowDown");
    const oldest = menu.getByRole("menuitemradio", { name: "最早优先" });
    await expect(oldest).toBeFocused();
    await page.keyboard.press("Enter");
    await menu.getByRole("radio", { name: "代码", exact: true }).click();
    await expect(menu.getByRole("menuitemradio", { name: "仅带附件" })).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(page.getByRole("heading", { name: "没有符合筛选条件的邮件" })).toBeVisible();
    await expect(page.locator(".list-status-bar")).toContainText("代码");
    await page.locator(".empty-state").getByRole("button", { name: "清除筛选" }).click();
    await expect(trigger).toBeFocused();
    await expect(page.locator("#mail-search")).toHaveValue("july-review-notes.pdf");
    await expect(rows).toHaveCount(1);
    await trigger.click();
    await expect(oldest).toBeChecked();
    await expect(menu.getByRole("menuitemradio", { name: "全部邮件" })).toBeChecked();
    await expect(menu.getByRole("radio", { name: "全部类型" })).toBeChecked();
  });

  test("keeps search and filter controls reachable in a dark 840x520 desktop window", async ({ page }) => {
    await page.setViewportSize({ width: 840, height: 520 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.addInitScript(() => localStorage.setItem("nami-mail.locale-preference", "en-US"));
    await bootDemo(page, "/?demo=1&desktop=1&platform=win32");
    const header = page.locator(".column-header");
    const title = header.getByRole("heading", { name: "Inbox", exact: true });
    await expect(title).toBeVisible();
    expect(await title.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await header.getByRole("button", { name: "Search mail", exact: true }).click({ timeout: 5000 });
    const search = page.locator("#mail-search");
    await search.fill("july-review-notes.pdf");
    const scope = page.getByRole("radiogroup", { name: "Search scope" });
    await scope.getByRole("radio", { name: "This view" }).focus();
    await page.keyboard.press("ArrowRight");
    const global = scope.getByRole("radio", { name: "All mail" });
    await expect(global).toBeFocused();
    await expect(global).toBeChecked();
    await header.getByRole("button", { name: "Sort & filter" }).click();
    const menu = page.getByRole("menu", { name: "Sort & filter" });
    await menu.getByRole("radio", { name: "Code", exact: true }).click();
    await page.keyboard.press("Home");
    await expect(menu.getByRole("radio", { name: "Any type" })).toBeChecked();
    await expect(menu.getByRole("menuitemradio", { name: "With attachments" })).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(search).toBeVisible();
    const reset = page.locator(".active-mail-filter");
    await expect(reset).toBeInViewport();
    await reset.click();
    await expect(global).toBeChecked();
    await expect(search).toHaveValue("july-review-notes.pdf");
  });

  test("keeps quick actions visible while tabbing into the active row", async ({ page }) => {
    await bootDemo(page);
    const active = page.locator('.message-item[tabindex="0"]');
    await active.focus();
    await page.keyboard.press("Tab");
    const actions = page.locator('.message-item[tabindex="0"] + .row-quick-actions');
    await expect(actions.getByRole("button").first()).toBeFocused();
    await expect(actions).toHaveCSS("opacity", "1");
    await page.keyboard.press("Tab");
    await expect(actions.getByRole("button").nth(1)).toBeFocused();
    await expect(actions).toHaveCSS("opacity", "1");
    await expect(page.locator('.message-item[tabindex="-1"] + .row-quick-actions button[tabindex="0"]')).toHaveCount(0);
  });

  test("opens dates above notifications with an empty search field at 1120x680", async ({ page }) => {
    await page.setViewportSize({ width: 1120, height: 680 });
    await bootDemo(page, "/?demo=1&desktop=1&platform=win32");
    const title = page.locator(".column-header h1");
    expect(await title.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
    await page.locator(".search-toggle").click();
    const search = page.locator("#mail-search");
    await expect(search).toBeFocused();
    await page.locator(".list-filter-toggle").click();
    const menu = page.getByRole("menu", { name: "排序与筛选" });
    await expect(menu).toBeVisible();
    await expect(page.locator(".auto-reply-toast")).toBeVisible();
    await menu.getByRole("button", { name: "开始日期" }).click({ timeout: 5000 });
    await expect(page.locator(".date-picker-panel")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeVisible();
    await expect(search).toBeVisible();
  });

  test("distinguishes an empty filter from an empty inbox and lets the toolbar restore it", async ({ page }) => {
    await bootDemo(page);
    const trigger = page.getByRole("button", { name: "排序与筛选" });
    await trigger.click();
    await page.getByRole("radio", { name: "代码", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { name: "没有符合筛选条件的邮件" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "收件箱为空" })).toHaveCount(0);
    await page.locator(".list-status-bar").getByRole("button", { name: /清除筛选.*代码/ }).click();
    await expect(trigger).toBeFocused();
    await expect(page.locator(".message-item").first()).toBeVisible();
  });

  test("hover reveals quick actions and starring toggles the row state", async ({ page }) => {
    await bootDemo(page);

    const row = page.locator(".message-list-row", { hasText: "周末，在安静的地方见" }).first();
    await row.hover();

    const actions = row.locator(".row-quick-actions");
    const star = actions.locator(".row-quick-action").first();
    // opacity lives on the actions container; the buttons themselves always
    // compute to opacity 1 and only hide via the parent.
    await expect(actions).toHaveCSS("opacity", "1");
    await expect(star).toHaveAttribute("aria-label", "添加星标");
    await star.click();
    await expect(row.locator(".row-quick-action.active-star")).toBeVisible();
    await expect(actions.locator(".row-quick-action").first()).toHaveAttribute("aria-label", "取消星标");

    // Leaving the row hides the actions again.
    await page.locator(".sidebar").hover();
    await expect(actions).toHaveCSS("opacity", "0");
  });

  test("right-click opens the context menu and archiving removes the row", async ({ page }) => {
    await bootDemo(page);

    const row = page.locator(".message-item", { hasText: "周末，在安静的地方见" }).first();
    const countBefore = await page.locator(".message-item").count();
    await row.click({ button: "right" });

    const menu = page.locator(".context-menu");
    await expect(menu).toBeVisible();
    await menu.locator(".context-menu-item", { hasText: "归档" }).click();
    await expect(menu).not.toBeVisible();
    await expect(page.locator(".message-item")).toHaveCount(countBefore - 1);
  });

  test("long conversation collapses to first and last message and can be expanded", async ({ page }) => {
    await bootDemo(page);

    await page.locator(".message-item", { hasText: "Re: launch checklist" }).first().click();
    await expect(page.locator(".thread-strip")).toBeVisible();

    const toggle = page.locator(".thread-strip-toggle");
    await expect(toggle).toBeVisible();

    // Reach the expanded state regardless of the persisted collapse pref.
    const items = page.locator(".thread-strip-item");
    for (let attempt = 0; attempt < 2 && (await items.count()) !== 6; attempt += 1) {
      await toggle.click();
    }
    await expect(items).toHaveCount(6);

    await toggle.click();
    await expect(items).toHaveCount(2);
    await expect(page.locator(".thread-strip-fold")).toBeVisible();
  });
});

test.describe("Nami Mail navigation history", () => {
  test("browser side buttons restore account folders and the open message", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Mouse side buttons are sent through Chromium DevTools.");
    await bootDemo(page);
    const originalUrl = page.url();
    const session = await page.context().newCDPSession(page);
    const clickSideButton = async (button: "back" | "forward") => {
      const input = { x: 700, y: 100, button, clickCount: 1 };
      await session.send("Input.dispatchMouseEvent", { ...input, type: "mousePressed", buttons: button === "back" ? 8 : 16 });
      await session.send("Input.dispatchMouseEvent", { ...input, type: "mouseReleased", buttons: 0 });
    };
    const allAccounts = page.locator(".account-list > button[aria-pressed]");
    const account = page.locator(".account-tree-main").first();
    const folder = page.locator(".folder-list.show button[aria-pressed]").first();

    await account.click();
    await expect(account).toHaveAttribute("aria-pressed", "true");
    await folder.click();
    await expect(folder).toHaveAttribute("aria-pressed", "true");

    await clickSideButton("back");
    await expect(account).toHaveAttribute("aria-pressed", "true");
    await expect(folder).toHaveAttribute("aria-pressed", "false");
    await clickSideButton("forward");
    await expect(folder).toHaveAttribute("aria-pressed", "true");

    await page.goBack();
    await expect(folder).toHaveAttribute("aria-pressed", "false");
    await page.goBack();
    await expect(allAccounts).toHaveAttribute("aria-pressed", "true");

    const subject = "Re: launch checklist";
    const message = page.locator(".message-item", { hasText: subject }).first();
    const readerHeading = page.locator('[data-tour-target="reader-title"]').getByRole("heading");
    await message.click();
    await expect(readerHeading).toHaveText(subject);
    await clickSideButton("back");
    await expect(readerHeading).toHaveCount(0);
    await clickSideButton("forward");
    await expect(readerHeading).toHaveText(subject);
    await expect(page).toHaveURL(originalUrl);
  });

  test("desktop browser shortcuts navigate the mailbox and preserve an open composer", async ({ page }) => {
    await bootDemo(page, "/?demo=1&desktop=1&platform=win32");
    const originalUrl = page.url();

    const views = page.locator(".nav-section");
    const inbox = views.getByRole("button", { name: /^收件箱/ });
    const starred = views.getByRole("button", { name: /^已标星/ });
    await starred.click();
    await expect(starred).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Alt+ArrowLeft");
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Alt+ArrowRight");
    await expect(starred).toHaveAttribute("aria-pressed", "true");

    for (const [key, view] of [["BrowserBack", inbox], ["BrowserForward", starred]] as const) {
      // A DOM event exercises the renderer's dedicated media-key route without
      // Chromium's own navigation fallback helping the assertion.
      await page.evaluate((key) => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })), key);
      await expect(view).toHaveAttribute("aria-pressed", "true");
    }

    await page.locator(".compose-button").click();
    const subject = page.locator("#compose-subject");
    await subject.fill("Navigation regression draft");
    await page.keyboard.press("Alt+ArrowLeft");
    await expect(subject).toHaveValue("Navigation regression draft");
    await expect(subject).toBeFocused();
    await expect(starred).toHaveAttribute("aria-pressed", "true");
    await expect(page).toHaveURL(originalUrl);
  });
});

test.describe("compact desktop interactions", () => {
  test.use({ viewport: { width: 840, height: 520 } });

  test("Escape closes the date picker, then the schedule popover, then asks about the draft", async ({ page }) => {
    await bootDemo(page, "/?demo=1&desktop=1&platform=win32");
    await page.locator(".compose-button").click();
    const compose = page.getByRole("dialog", { name: "新邮件", exact: true });
    const subject = compose.locator("#compose-subject");
    await subject.fill("Keep this draft");
    const schedule = page.getByRole("dialog", { name: "定时发送", exact: true });
    const trigger = compose.getByRole("button", { name: "定时发送", exact: true }).filter({ visible: true });
    await trigger.click();
    await expect(schedule).toBeVisible();
    await schedule.getByRole("button", { name: "定时发送", exact: true }).click();
    const picker = page.locator(".date-picker-panel");
    await expect(picker).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(schedule).toBeVisible();
    await schedule.getByRole("button", { name: "1 小时后" }).focus();
    await page.keyboard.press("Escape");
    await expect(schedule).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(subject).toHaveValue("Keep this draft");

    const discard = page.getByRole("alertdialog", { name: "放弃这封邮件？" });
    await expect(discard).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(discard).toBeVisible();
  });

  for (const copy of [
    { locale: "zh-CN", theme: "dark", search: "搜索邮件", results: "搜索结果", sort: "排序与筛选", from: "开始日期", clearDates: "清除日期范围", query: "账单" },
    { locale: "en-US", theme: "light", search: "Search mail", results: "Search results", sort: "Sort & filter", from: "From date", clearDates: "Clear date range", query: "launch checklist" },
  ] as const) {
    test(`search and date filters fit at 840×520 in ${copy.locale}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: copy.theme });
      await page.addInitScript((locale) => localStorage.setItem("nami-mail.locale-preference", locale), copy.locale);
      await bootDemo(page, "/?demo=1&desktop=1&platform=win32");
      await expect(page.locator("html")).toHaveAttribute("data-theme", copy.theme);
      const searchTrigger = page.getByRole("button", { name: copy.search, exact: true });
      const sortTrigger = page.getByRole("button", { name: copy.sort, exact: true });
      await searchTrigger.focus();
      await page.keyboard.press("Tab");
      await expect(sortTrigger).toBeFocused();

      await page.keyboard.press("Control+k");
      const search = page.getByRole("textbox", { name: copy.search });
      await expect(search).toBeFocused();
      await search.fill(copy.query);
      const header = page.locator(".column-header");
      await expect(header.getByRole("heading", { name: copy.results, exact: true })).toBeVisible();
      await expect.poll(() => header.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const heading = element.querySelector("h1")!;
        const title = heading.getBoundingClientRect();
        const actions = element.querySelector(".header-actions")!.getBoundingClientRect();
        const field = element.querySelector(".search-wrap")!.getBoundingClientRect();
        return heading.scrollWidth <= heading.clientWidth && field.top >= Math.max(title.bottom, actions.bottom) && actions.right <= bounds.right;
      })).toBe(true);
      await page.keyboard.press("Escape");
      await expect(searchTrigger).toBeFocused();
      await expect(search).toBeHidden();
      await expect(header.getByRole("heading")).toContainText(copy.query);

      await sortTrigger.click();
      const menu = page.getByRole("menu", { name: copy.sort });
      await expect.poll(() => menu.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const hit = document.elementFromPoint(bounds.left + 12, bounds.top + 20);
        return bounds.left >= 0 && bounds.right <= window.innerWidth && bounds.top >= 0
          && bounds.bottom <= window.innerHeight && element.contains(hit);
      })).toBe(true);
      const from = menu.getByRole("button", { name: copy.from });
      await from.click();
      const picker = page.locator(".date-picker-panel");
      await expect(picker).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(picker).toBeHidden();
      await expect(menu).toBeVisible();
      await from.click();
      await picker.locator(".date-picker-day.today").click();
      const clearDates = menu.getByRole("button", { name: copy.clearDates });
      await clearDates.click();
      await expect(clearDates).toBeHidden();
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await expect(sortTrigger).toBeFocused();
    });
  }

  test("settings search focuses the destination tab and supports keyboard tab switching", async ({ page }) => {
    await bootDemo(page, "/?demo=1&desktop=1&platform=win32");
    await page.locator(".icon-rail").getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    const search = settings.getByRole("combobox", { name: "搜索设置..." });
    await search.fill("CLI");
    await settings.getByRole("option", { name: "终端命令行 (CLI)", exact: true }).click();
    const cli = settings.getByRole("tab", { name: "终端命令行 (CLI)", exact: true });
    await expect(cli).toBeFocused();
    await expect(cli).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => cli.evaluate((element) => {
      const tab = element.getBoundingClientRect();
      const body = element.closest(".settings-body")!.getBoundingClientRect();
      return tab.top >= body.top && tab.bottom <= body.bottom;
    })).toBe(true);

    const clients = settings.getByRole("tab", { name: "已授权客户端" });
    const mcp = settings.getByRole("tab", { name: "接入外部 AI (MCP 服务)" });
    await page.keyboard.press("ArrowRight");
    await expect(clients).toBeFocused();
    await expect(clients).toHaveAttribute("aria-selected", "true");
    await expect(cli).toHaveAttribute("tabindex", "-1");
    await page.keyboard.press("Home");
    await expect(mcp).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(clients).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(cli).toBeFocused();
    await page.keyboard.press("End");
    await expect(clients).toBeFocused();

    await search.fill("内置工具");
    await settings.getByRole("option", { name: "内置原生工具", exact: true }).click();
    await expect(settings.getByRole("tab", { name: /^内置原生工具/ })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    const extensions = settings.getByRole("tab", { name: /^MCP 扩展服务/ });
    await expect(extensions).toBeFocused();
    await expect(extensions).toHaveAttribute("aria-selected", "true");
  });
});
