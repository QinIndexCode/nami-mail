import { expect, test, type Locator } from "@playwright/test";
import { bootDemo } from "./helpers";

async function fillReact(locator: Locator, value: string): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  await locator.dispatchEvent("focus");
  await locator.evaluate((el: HTMLInputElement | HTMLTextAreaElement, text: string) => {
    const prototype =
      el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    setter?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  await expect(locator).toHaveValue(value);
}

test.describe("Nami Mail demo smoke", () => {
  test("app boots and renders the mail shell", async ({ page }) => {
    await page.goto("/?demo=1");

    await expect(page.locator("#nami-splash")).toHaveClass(/done/, { timeout: 15_000 });
    const terms = page.locator(".translation-terms-card");
    if (await terms.isVisible().catch(() => false)) {
      await terms.locator(".primary-button").click();
    }
    await expect(page.locator(".compose-button")).toBeVisible();
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect(page.locator("#mail-search")).toBeVisible();
    await expect(page.locator(".message-item").first()).toBeVisible();
    expect(await page.locator(".message-item").count()).toBeGreaterThanOrEqual(3);
  });

  test("opening a message shows the reader", async ({ page }) => {
    await bootDemo(page);

    await page.locator(".message-item", { hasText: "周末，在安静的地方见" }).first().click();
    await expect(page.locator(".reader-column")).toBeVisible();
    await expect(page.locator(".mail-title h2")).toContainText("周末，在安静的地方见");
    await expect(page.locator(".mail-content")).toBeVisible();
  });

  test("search filters the message list and can be cleared", async ({ page }) => {
    await bootDemo(page);
    const total = await page.locator(".message-item").count();

    // The header search is an icon toggle: expand it before typing.
    await page.locator(".search-toggle").click();
    await page.locator("#mail-search").fill("林澈");
    await expect(page.locator(".message-item")).toHaveCount(1);

    await page.locator(".search-clear").click();
    await expect(page.locator(".message-item")).toHaveCount(total);
  });

  test("settings opens, theme switches, and closes via Escape", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await bootDemo(page);
    const root = page.locator("html");
    await expect(root).toHaveAttribute("data-theme", "light");

    const settingsButton = page.locator(".icon-rail").getByRole("button", { name: "设置", exact: true });
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    // Pointer activation can open the lazy dialog without moving DOM focus to the button.
    await settingsButton.evaluate((button) => {
      button.addEventListener("mousedown", (event) => event.preventDefault(), { once: true });
    });
    await settingsButton.click();
    await expect(settings).toBeVisible();

    await page.locator("#settings-nav-appearance").click();

    const theme = settings.getByRole("group", { name: "主题", exact: true });
    const darkOption = theme.getByRole("button", { name: "深色", exact: true });
    await darkOption.click();
    await expect(darkOption).toHaveAttribute("aria-pressed", "true");
    await expect(root).toHaveAttribute("data-theme", "dark");

    await page.keyboard.press("Escape");
    await expect(settings).not.toBeVisible({ timeout: 5_000 });
    await expect(settingsButton).toBeFocused();
  });

  test("compose sends a demo message and shows a toast without contacting model services", async ({ page }) => {
    const modelRequests: string[] = [];
    await page.route(/\/api\/agent\/(providers|polish)\b/, (route) => {
      modelRequests.push(route.request().url());
      return route.abort();
    });
    await bootDemo(page);

    await page.locator(".compose-button").click();
    await expect(page.locator(".compose-card")).toBeVisible();

    await fillReact(page.locator("#compose-to"), "friend@example.com");
    await fillReact(page.locator("#compose-subject"), "E2E smoke");
    await fillReact(page.locator(".compose-body"), "Hello from the smoke test.");
    const polish = page.locator(".compose-polish-button").first();
    await expect(polish).toHaveAttribute("aria-disabled", "true");
    await expect(polish).toHaveAttribute("data-tooltip", "演示模式下无法润色正文。");
    // aria-disabled still permits native click events. The action must guard itself.
    await polish.evaluate((button: HTMLButtonElement) => button.click());

    await page.locator(".compose-card button[type='submit']").click();
    await expect(page.locator(".compose-card")).not.toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".toast")).toBeVisible();
    expect(modelRequests).toEqual([]);
  });

  test("agent workspace opens from the launch button", async ({ page }) => {
    await bootDemo(page);

    await page.locator(".agent-launch-button").first().click();
    await expect(page.locator(".agent-workspace")).toBeVisible();
    // Demo mode boots with a prebuilt sample conversation so the transcript
    // styling can be reviewed without a backend; assert that conversation.
    await expect(page.locator(".agent-workspace")).toContainText("季度回顾会议准备");
  });

  test("batch selection shows delete confirmation dialog, cancels on Escape, and deletes on confirm", async ({ page }) => {
    await bootDemo(page);

    // Enter selection mode
    await page.locator(".selection-toggle").click();
    await expect(page.locator(".selection-toolbar")).toBeVisible();

    // Select first two messages
    const items = page.locator(".message-item");
    await items.nth(0).click();
    await items.nth(1).click();
    await expect(page.locator(".selection-count")).toContainText("2");

    // Click trash button in selection toolbar
    await page.locator(".selection-action-danger").click();

    // Secondary confirmation modal appears
    const dialog = page.locator(".confirmation-card");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("h3")).toContainText("2");

    // Wait for the entrance animation to finish
    await page.waitForTimeout(250);

    // Capture visual artifact for user
    await page.screenshot({ path: "output/screenshots/13-batch-delete-confirm.png" });

    // Cancel closes dialog without deleting
    await dialog.locator("button", { hasText: "取消" }).click();
    await expect(dialog).not.toBeVisible();
    await expect(page.locator(".selection-count")).toContainText("2");

    // Re-open and verify Escape closes it
    await page.locator(".selection-action-danger").click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();

    // Re-open and confirm move to trash
    await page.locator(".selection-action-danger").click();
    await expect(dialog).toBeVisible();
    await dialog.locator(".danger-button").click();
    await expect(dialog).not.toBeVisible();
    await expect(page.locator(".toast")).toBeVisible();
  });
});
