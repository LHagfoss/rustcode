import type { Page } from "@playwright/test";
import { expect, send, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

async function crashEngine(page: Page) {
  await page.evaluate(() =>
    (globalThis as unknown as { __mockEngine: { crash(): void } }).__mockEngine.crash(),
  );
}

const APPROVAL = "edit src/app.ts";
const DONE = "Done. I updated the greeting in src/app.ts";

test("a turn cut off by a crash continues once and its approval still works", async ({ page }) => {
  const main = page.locator("main");
  await send(page, "Crash during approval");
  await expect(main.getByRole("region", { name: "Approval needed" })).toContainText(APPROVAL);

  await crashEngine(page);

  await expect(main.getByText("Continued after a restart")).toHaveCount(1);
  await expect(main.getByRole("region", { name: "Approval needed" })).toHaveCount(1);
  await main.getByRole("button", { name: /^Allow once(?:\s+⏎)?$/ }).click();
  await expect(main.getByText(DONE)).toBeVisible();
  await expect(main.getByRole("region", { name: "Approval needed" })).toHaveCount(0);
  await expect(main.getByText("Continued after a restart")).toHaveCount(1);
});

test("a message sent after a crash runs on the restarted engine", async ({ page }) => {
  const main = page.locator("main");
  await expect(page.locator("aside").getByText("Bump the bun lockfile")).toBeVisible();
  await crashEngine(page);
  await expect(page.locator("aside").getByText("Bump the bun lockfile")).toBeVisible();

  await send(page, "After the crash");
  await expect(main.getByRole("region", { name: "Approval needed" })).toContainText(APPROVAL);
  await main.getByRole("button", { name: /^Allow once(?:\s+⏎)?$/ }).click();
  await expect(main.getByText(DONE)).toBeVisible();
});

test("the server cannot be restarted from the palette while a turn runs", async ({ page }) => {
  await send(page, "Restart during approval");
  await expect(page.locator("main").getByRole("region", { name: "Approval needed" })).toContainText(APPROVAL);
  await page.keyboard.press("Meta+k");
  await page.getByLabel("Search threads and actions").fill("Restart server");
  const palette = page.getByRole("dialog");
  await expect(palette.getByText("A turn is running")).toBeVisible();
  const restart = palette.getByRole("option", { name: /Restart server/ });
  await expect(restart).toHaveAttribute("aria-disabled", "true");
  await expect(restart).toHaveAttribute("aria-selected", "true");
  await page.getByLabel("Search threads and actions").press("Enter");
  await expect(page.getByText("Restarting the server…")).toHaveCount(0);
  await expect(page.locator("main").getByRole("region", { name: "Approval needed" })).toContainText(APPROVAL);
});

test("a thread reopened after a crash shows its transcript once", async ({ page }) => {
  const thread = page.locator("aside").getByText("Bump the bun lockfile");
  await thread.click();
  const main = page.locator("main");
  const log = main.getByRole("log", { name: "Bump the bun lockfile" });
  await expect(log.getByText(/ · 9s$/)).toHaveCount(1);

  await crashEngine(page);
  await page.locator("aside").getByText("Tidy the pricing page copy").click();
  await thread.click();

  await expect(log.getByText(/ · 9s$/)).toHaveCount(1);
});
