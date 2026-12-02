import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("chooses how much a new thread may do without asking", async ({ page }) => {
  const main = page.getByRole("main");
  const permissions = main.getByRole("button", { name: /^Permissions/ });
  const footer = main.locator(".rc-composer-footer");
  await expect(footer).toHaveCSS("opacity", "0");
  await main.getByRole("textbox", { name: "Message" }).hover();
  await expect(footer).toHaveCSS("opacity", "1");
  await permissions.click();
  await expect(page.getByRole("menuitemradio", { name: /^Ask/ })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemradio", { name: /^Auto-edit/ }).click();

  await expect(main.getByRole("button", { name: "Permissions: Auto-edit" })).toBeVisible();
});

test("starts a new thread in another project folder", async ({ page }) => {
  const main = page.getByRole("main");
  await main.getByRole("textbox", { name: "Message" }).hover();
  await main.getByRole("button", { name: /^Project folder/ }).click();
  await page.getByRole("menuitem", { name: /^website/ }).click();

  await expect(main.getByRole("button", { name: "Project folder: website" })).toBeVisible();
  await expect(main.getByRole("heading", { name: /What should we build in website/ })).toBeVisible();
});

test("runs a new thread in a worktree of its own", async ({ page }) => {
  const main = page.getByRole("main");
  await main.getByRole("textbox", { name: "Message" }).hover();
  const worktree = main.getByRole("button", { name: "Run in a new worktree" });
  await expect(worktree).toHaveAttribute("aria-pressed", "false");
  await worktree.click();

  await expect(worktree).toHaveAttribute("aria-pressed", "true");
});

test("opens a new thread from an open one with the shortcut", async ({ page }) => {
  await page
    .getByRole("complementary", { name: "Threads" })
    .getByRole("button", { name: /^Give the settings panel a search field/ })
    .click();
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Give the settings panel a search field" })).toBeVisible();

  await page.keyboard.press("Meta+n");

  await expect(main.getByRole("heading", { name: "New thread", level: 1 })).toBeVisible();
  await expect(main.getByRole("textbox", { name: "Message" })).toBeFocused();
});
