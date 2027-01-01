import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const live = (page: Page) => page.locator("[data-toast]");

async function settle(page: Page, title: string) {
  const row = page
    .getByRole("complementary", { name: "Threads" })
    .locator("[data-glide-row]")
    .filter({ hasText: title });
  await expect(async () => {
    await row.hover();
    await row.getByRole("button", { name: "Settle", exact: true }).click({ timeout: 2_000 });
  }).toPass();
  const card = live(page).filter({ hasText: title });
  await expect(card).toBeVisible();
  return { row, card };
}

async function drag(page: Page, title: string, by: number) {
  const card = live(page).filter({ hasText: title });
  await card.hover({ position: { x: 24, y: 12 } });
  const box = (await card.boundingBox())!;
  const [x, y] = [box.x + 24, box.y + 12];
  await page.mouse.down();
  await page.mouse.move(x + by, y, { steps: 8 });
  return card;
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("a toast follows the pointer, comes back, and leaves past its edge", async ({ page }) => {
  const { card } = await settle(page, "Bump the bun lockfile");
  await drag(page, "Bump the bun lockfile", -60);
  await expect(card).toHaveCSS("translate", /^-\d/);
  await page.mouse.up();
  await expect(card).toHaveCSS("translate", "none");

  await drag(page, "Bump the bun lockfile", 160);
  await page.mouse.up();
  await expect(card).toHaveCount(0);
});

test("the × closes a toast, and a click beside Undo does not", async ({ page }) => {
  const { row, card } = await settle(page, "Bump the bun lockfile");
  await card.getByText("Settled").click();
  await card.getByRole("button", { name: "Undo" }).click();
  await expect(card).toHaveCount(0);
  await expect(row).toBeVisible();

  const again = await settle(page, "Bump the bun lockfile");
  await again.card.getByRole("button", { name: /^Dismiss/ }).click();
  await expect(again.card).toHaveCount(0);
  await expect(again.row).toHaveCount(0);
});

/** Stops the page's timers, so a card on its way out stays there until the test has looked. */
async function holdTimers(page: Page) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);
}

test("a notice that returns while its card is thrown out is shown again", async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  const { card } = await settle(page, "Bump the bun lockfile");
  await holdTimers(page);
  await drag(page, "Bump the bun lockfile", 160);
  await page.mouse.up();
  await expect(card).toHaveCSS("opacity", "0");

  const aside = page.getByRole("complementary", { name: "Threads" });
  await aside.getByRole("button", { name: "Settled", exact: true }).click();
  const done = aside.locator("[data-glide-row]").filter({ hasText: "Bump the bun lockfile" });
  await done.hover();
  await done.getByRole("button", { name: "Unsettle" }).click();
  await aside.getByRole("button", { name: "Back to threads" }).click();
  await expect(card).toHaveCSS("opacity", "0");
  await settle(page, "Bump the bun lockfile");
  await expect(card).toHaveCSS("opacity", "1");
  await expect(card).toHaveCSS("translate", "none");
});

test("dismissing every card by keyboard ends in the composer, not on a card that is leaving", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/");
  const question = live(page).filter({ hasText: "Tidy the pricing page copy" });
  await expect(question).toBeVisible();
  const first = await settle(page, "Bump the bun lockfile");
  const second = await settle(page, "Review agent screenshots");
  await holdTimers(page);

  await second.card.getByRole("button", { name: /^Dismiss/ }).focus();
  await page.keyboard.press("Enter");
  await expect(first.card.getByRole("button", { name: /^Dismiss/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(question.getByRole("button", { name: /^Dismiss/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
  await expect(live(page)).toHaveCount(3);
});
