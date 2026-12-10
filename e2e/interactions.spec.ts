import { expect, test } from "@playwright/test";
import { bootDemo } from "./helpers";

test.describe("Nami Mail message interactions", () => {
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
    await page.goto("/?demo=1&desktop=1&platform=win32");
    const originalUrl = page.url();
    await expect(page.locator("#nami-splash")).toBeHidden({ timeout: 15_000 });
    const terms = page.locator(".translation-terms-card");
    if (await terms.isVisible()) await terms.locator(".primary-button").click();
    await expect(page.locator(".message-item").first()).toBeVisible();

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
