import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Thread list" })
    .getByRole("button", { name: /^Add the login form, It waits/ })
    .click();
  await expect(chat(page).getByRole("heading", { name: "Add the login form", level: 1 })).toBeVisible();
});

function chat(page: Page) {
  return page.getByRole("main", { name: "Chat" });
}

function floatingInfo(page: Page) {
  return page.getByRole("complementary", { name: "Thread info" });
}

function panel(page: Page) {
  return page.getByRole("complementary", { name: "Side panel" });
}

test("shows the worktree's branch and folder for a thread", async ({ page }) => {
  await expect(floatingInfo(page)).toContainText("feat/login-form");
  await floatingInfo(page)
    .getByRole("button", { name: /^(rustcode|feat-login-form)$/ })
    .click();
  await expect(page.getByRole("menu", { name: /^Project: / })).toBeVisible();
});

test("lists the thread's changed files in the Changes tab", async ({ page }) => {
  await floatingInfo(page)
    .getByRole("button", { name: /^Changes/ })
    .click();

  await expect(panel(page).getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "true");
  await expect(panel(page).getByText("LoginForm.tsx").first()).toBeVisible();
});

test("starts with a folded file diff and opens it on demand", async ({ page }) => {
  await floatingInfo(page)
    .getByRole("button", { name: /^Changes/ })
    .click();
  const file = panel(page).getByRole("button", { name: "src/ui/LoginForm.tsx", exact: true });
  const line = panel(page).getByText('<button type="submit">Sign in</button>');
  await expect(file).toHaveAttribute("aria-expanded", "false");
  await expect(line).toHaveCount(0);

  await file.click();
  await expect(file).toHaveAttribute("aria-expanded", "true");
  await expect(line).toBeVisible();

  await file.click();
  await expect(file).toHaveAttribute("aria-expanded", "false");
  await expect(line).toHaveCount(0);
});

test("stages one changed file", async ({ page }) => {
  await floatingInfo(page)
    .getByRole("button", { name: /^Changes/ })
    .click();
  await panel(page).getByRole("button", { name: "Stage src/app.ts" }).click();
  await expect(panel(page).getByText(/^Staged \(1\)/)).toBeVisible();
  await expect(panel(page).getByText(/Unstaged \(2\)/)).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Unstage src/app.ts" })).toBeVisible();
});

test("declines a destructive command and moves to the next approval", async ({ page }) => {
  const bar = chat(page).getByRole("region", { name: "Approval needed" });
  await expect(bar).toContainText("rm -rf node_modules");

  await bar.getByRole("button", { name: /^Decline/ }).click();

  await expect(chat(page).getByRole("region", { name: "Approval needed" })).not.toContainText(
    "rm -rf node_modules",
  );
  await expect(chat(page).getByRole("region", { name: "Approval needed" })).toContainText("LoginForm.tsx");
});

test("offers a paired remote machine when moving a thread", async ({ page }) => {
  await floatingInfo(page).getByRole("button", { name: "This Mac" }).click();

  const menu = page.getByRole("menu", { name: "Move this thread to" }).first();
  await expect(menu.getByRole("menuitemradio", { name: /^This Mac/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(menu.getByRole("menuitemradio", { name: /^Lars's Linux box/ })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});
