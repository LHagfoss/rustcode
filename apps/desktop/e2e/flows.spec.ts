import type { Page } from "@playwright/test";
import { expect, openThread, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

function sidebar(page: Page) {
  return page.getByRole("complementary", { name: "Threads" });
}

test("opens the Dashboard with activity and pull requests", async ({ page }) => {
  await sidebar(page)
    .getByRole("button", { name: /^Dashboard/ })
    .click();
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Activity" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Pull requests" })).toBeVisible();
});

test("opens Loops with the Orbit hero, paused group, and priority groups", async ({ page }) => {
  await sidebar(page)
    .getByRole("button", { name: /^Loops/ })
    .click();
  await expect(page.getByRole("region", { name: "Loops at a glance" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Paused" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Priority 1" })).toBeVisible();
});

test("answers a question from Needs you", async ({ page }) => {
  await sidebar(page).getByRole("button", { name: "Needs you 3" }).click();
  const main = page.locator("main");
  await expect(main.getByText("Which tone should the pricing blurbs use?")).toBeVisible();
  const answer = main.getByRole("button", { name: /Plain and short/ });

  await answer.click();
  await expect(answer).toHaveCount(0);
  await expect(sidebar(page).getByRole("button", { name: "Needs you 2" })).toBeVisible();
});

test("declines one of two pending approvals", async ({ page }) => {
  await openThread(page, "Add the login form");
  const main = page.locator("main");
  await expect(main.getByText("Waiting for approval")).toHaveCount(2);

  await main.getByRole("button", { name: /^Deny/ }).first().click();
  await expect(main.getByText("Waiting for approval")).toHaveCount(1);
});

test("settles a thread from the sidebar", async ({ page }) => {
  const aside = sidebar(page);
  await expect(aside.getByRole("button", { name: "Settled 9" })).toBeVisible();
  const row = aside.locator("[data-glide-row]").filter({ hasText: "Bump the bun lockfile" });
  await expect(async () => {
    await row.hover();
    await row.getByRole("button", { name: "Settle", exact: true }).click({ timeout: 2_000 });
  }).toPass();

  await expect(aside.getByText("Bump the bun lockfile")).toHaveCount(0);
  await expect(aside.getByRole("button", { name: "Settled 10" })).toBeVisible();
});

test("shows a thread's pull request and opens its changes", async ({ page }) => {
  await openThread(page, "Add the login form");
  await page.locator("[data-floating-thread-info-handle]").hover();
  const floating = page.getByRole("complementary", { name: "Thread info" });
  await expect(floating.getByText("Checks failing")).toBeVisible();
  await floating.getByRole("button", { name: "Dock full panel" }).click();

  const lists = page.getByRole("navigation", { name: "Thread lists" });
  await expect(lists.getByText("Checks failing")).toBeVisible();

  await lists.getByRole("button", { name: /^Pull requests/ }).click();
  await expect(page.getByText("feat(desktop): add the login form")).toBeVisible();
  await page.getByRole("button", { name: "Back to Thread info" }).click();

  await lists.getByRole("button", { name: /^Changes/ }).click();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByText("Changes (3)")).toBeVisible();
  await expect(page.getByRole("button", { name: "src/ui/Composer.tsx", exact: true })).toBeVisible();
});

test("switches a thread's model", async ({ page }) => {
  await openThread(page, "Add the login form");
  const model = page.getByRole("button", { name: "Model", exact: true });
  await expect(model).toContainText("GPT 6 Astra");

  await model.click();
  await page.getByRole("option", { name: "GPT 6 Luna" }).first().click();
  await expect(model).toContainText("GPT 6 Luna");
});
