import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /^Needs you/ }).click();
  await expect(inbox(page).getByRole("heading", { name: /^Needs you/, level: 1 })).toBeVisible();
});

function inbox(page: Page) {
  return page.getByRole("main", { name: "Needs you" });
}

function waiting(page: Page) {
  return inbox(page).getByRole("region", { name: "Waiting on you" });
}

test("answers an agent's question from the inbox", async ({ page }) => {
  const question = waiting(page)
    .getByRole("listitem")
    .filter({ hasText: "Which tone should the pricing blurbs use?" })
    .last();
  await question
    .getByRole("button", { name: /Plain and short/ })
    .first()
    .click();

  await expect(waiting(page).getByText("Which tone should the pricing blurbs use?")).toHaveCount(0);
});

test("allows a request without opening its thread", async ({ page }) => {
  const request = waiting(page)
    .getByRole("listitem")
    .filter({ hasText: "Wants to edit src/ui/Composer.tsx" });
  await request.getByRole("button", { name: "Allow" }).click();

  await expect(waiting(page).getByText("Wants to edit src/ui/Composer.tsx")).toHaveCount(0);
  await expect(inbox(page)).toBeVisible();
});

test("opens the thread behind a request", async ({ page }) => {
  const request = waiting(page)
    .getByRole("listitem")
    .filter({ hasText: "Wants to run rm -rf node_modules && bun install" });
  await request
    .getByRole("button", { name: /^Open( \d)?$/ })
    .first()
    .click();

  const chat = page.getByRole("main", { name: "Chat" });
  await expect(chat.getByRole("heading", { name: "Add the login form", level: 1 })).toBeVisible();
  await expect(chat.getByRole("region", { name: "Approval needed" })).toContainText("rm -rf node_modules");
});

test("dismisses everything that waits", async ({ page }) => {
  await inbox(page).getByRole("button", { name: "Dismiss all" }).click();

  await expect(waiting(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Needs you/ })).toHaveCount(0);
});
