import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("aside").getByText("Bump the bun lockfile")).toBeVisible();
});

async function sendAndApprove(page: Page, prompt: string) {
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(prompt);
  await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
  await composer.press("Enter");
  const main = page.locator("main");
  await expect(main.getByText("Allow edit src/app.ts?")).toBeVisible();
  await main.getByRole("button", { name: /^Approve/ }).click();
}

test("searches Settings, toggles Light and Dark mode, and closes with Escape", async ({ page }) => {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav).toBeVisible();

  const search = page.getByRole("textbox", { name: "Search settings" });
  await search.fill("Light or dark");
  await page.getByRole("option", { name: /Light or dark/ }).click();
  await expect(page.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();

  await page.getByRole("radio", { name: "Light", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  await page.reload();
  await expect(page.locator("aside").getByText("Bump the bun lockfile")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Appearance" })
    .click();
  await page.getByRole("radio", { name: "Dark", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.getByRole("textbox", { name: "Search settings" }).focus();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
});

test("renders a lazy-loaded Smart UI table view in a sandboxed frame and switches tabs", async ({ page }) => {
  await sendAndApprove(page, "show table");

  const group = page.getByRole("group", { name: "Open gaps" });
  const frame = group.locator("iframe");
  await expect(frame).toBeVisible();
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");

  const view = group.frameLocator("iframe");
  await expect(view.getByText("Files in question answers")).toBeVisible();
  await expect(async () => {
    await view.getByRole("tab", { name: "Closed" }).click();
    await expect(view.getByText("Nothing closed yet")).toBeVisible({ timeout: 1000 });
  }).toPass();
});

test("renders lazy-loaded VizView charts and checklists", async ({ page }) => {
  await sendAndApprove(page, "show charts");

  const main = page.locator("main");
  await expect(main.getByText("Test time by crate")).toBeVisible();
  await expect(main.getByText("Orchestrator v2")).toBeVisible();
  await expect(main.getByText("Worktrees")).toBeVisible();
  await expect(main.getByText("Fan-out compare")).toBeVisible();
});

test("renders Markdown code blocks and GFM tables in replies", async ({ page }) => {
  await sendAndApprove(page, "Update the greeting");

  const main = page.locator("main");
  await expect(main.getByText("Done. I updated the greeting in src/app.ts")).toBeVisible();
  await expect(main.locator("pre").filter({ hasText: 'const greeting = "hello, world";' })).toBeVisible();
  await expect(main.locator("table").getByText("24 pass")).toBeVisible();
});

test("dismisses the command palette with Escape without changing the open thread", async ({ page }) => {
  await page.locator("aside").getByText("Bump the bun lockfile").click();
  const main = page.locator("main");
  await expect(main.getByText("Worked for 9s")).toBeVisible();

  await page.getByRole("button", { name: "Search threads", exact: true }).click();
  const palette = page.getByRole("dialog");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(main.getByText("Worked for 9s")).toBeVisible();
});
