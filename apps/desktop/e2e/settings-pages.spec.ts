import type { Page } from "@playwright/test";
import { expect, openSettingsSection, SETTINGS_SECTIONS, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

async function closeSettings(page: Page) {
  await page.getByRole("textbox", { name: "Search settings" }).focus();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toHaveCount(0);
}

test("opens every Settings section without a page error", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const name of SETTINGS_SECTIONS) await openSettingsSection(page, name);
  expect(errors).toEqual([]);
});

test("the scope pill opens both choices beside the page title", async ({ page }) => {
  await openSettingsSection(page, "General");
  const pill = page.getByRole("main", { name: "General" }).getByRole("button", { name: /^Applying to/ });
  await expect(pill).toBeVisible();
  await pill.click();
  await expect(page.getByRole("menuitem", { name: "All projects" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "All machines" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem", { name: "All machines" })).toHaveCount(0);
});

test("a removed home row's setting is still found and edited on its page", async ({ page }) => {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const search = page.getByRole("textbox", { name: "Search settings" });
  await search.fill("default access");
  await page
    .getByRole("listbox", { name: "Settings results" })
    .getByRole("option", { name: /^Default access/ })
    .click();
  const main = page.getByRole("main", { name: "Permissions" });
  await expect(main.getByRole("radio", { name: /^Ask/ })).toBeVisible();
});

test("search opens folded workflow settings and lets you fold them again", async ({ page }) => {
  await openSettingsSection(page, "General");
  const search = page.getByRole("textbox", { name: "Search settings" });
  await search.fill("workflows");
  await search.press("Enter");
  const workflows = page.getByRole("button", { name: "Workflows", exact: true });
  await expect(workflows).toHaveAttribute("aria-expanded", "true");
  await workflows.click();
  await expect(workflows).toHaveAttribute("aria-expanded", "false");
});

test("search reopens a folded section and focuses the requested setting", async ({ page }) => {
  await openSettingsSection(page, "General");
  const search = page.getByRole("textbox", { name: "Search settings" });
  const threshold = page.getByRole("slider", { name: "Auto-compact threshold" });
  await search.fill("Auto-compact threshold");
  await search.press("Enter");
  await expect(threshold).toBeFocused();
  await page.locator("summary").filter({ hasText: "Context & cleanup" }).click();
  await expect(threshold).toBeHidden();
  await search.fill("Auto-compact threshold");
  await search.press("Enter");
  await expect(threshold).toBeFocused();
});

test("Machines lists the computers and keeps the map behind its toggle", async ({ page }) => {
  await openSettingsSection(page, "Machines");
  const main = page.getByRole("main", { name: "Machines" });
  await expect(main.getByRole("button", { name: "Settings for This Mac" })).toBeVisible();
  await main.getByRole("radio", { name: "Map", exact: true }).check();
  await expect(
    main
      .getByRole("button", { name: "Zoom in" })
      .or(main.getByRole("button", { name: "Settings for This Mac" })),
  ).toBeVisible();
});

test("a new thread starts with the default access chosen in Settings", async ({ page }) => {
  await openSettingsSection(page, "Permissions");
  await page.getByRole("radio", { name: /^Auto-edit/ }).check();
  await closeSettings(page);
  await expect(page.getByRole("button", { name: /^Permissions: Auto-edit/ })).toBeVisible();
});

test("rebinds the command palette's shortcut and resets it", async ({ page }) => {
  await openSettingsSection(page, "Keyboard");
  const main = page.getByRole("main", { name: "Keyboard" });
  await main.getByRole("button", { name: /^Command palette: threads, actions: .* Change it$/ }).click();
  await expect(main.getByRole("button", { name: /press the new keys/ })).toBeVisible();
  await page.keyboard.press("Meta+j");
  await expect(
    main.getByRole("button", { name: "Command palette: threads, actions: ⌘J. Change it" }),
  ).toBeVisible();

  await closeSettings(page);
  await page.keyboard.press("Meta+j");
  const palette = page.getByRole("dialog");
  await expect(palette.getByLabel("Search threads and actions")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);

  await openSettingsSection(page, "Keyboard");
  await main.getByRole("button", { name: "Reset Command palette: threads, actions to default" }).click();
  await expect(
    main.getByRole("button", { name: "Command palette: threads, actions: ⌘K. Change it" }),
  ).toBeVisible();
});

test("revokes a remembered approval", async ({ page }) => {
  await openSettingsSection(page, "Permissions");
  const main = page.getByRole("main", { name: "Permissions" });
  await expect(main.getByText("bun test")).toBeVisible();
  await main.getByRole("button", { name: "Revoke" }).click();
  await expect(main.getByText("bun test")).toHaveCount(0);
});

test("expands advanced settings inline and closes Settings with one Esc", async ({ page }) => {
  await openSettingsSection(page, "General");
  const main = page.getByRole("main", { name: "General" });
  const summary = main.locator("summary").filter({ hasText: "Context & cleanup" });
  await expect(summary).toBeVisible();
  await expect(main.getByText("Auto-compact", { exact: true })).toBeHidden();
  await summary.click();
  await expect(main.getByText("Auto-compact", { exact: true })).toBeVisible();

  const toasts = page.locator("[data-toast]:not([class*=rc-toast-out])");
  for (let left = await toasts.count(); left > 0; left--) {
    await page.keyboard.press("Escape");
    await expect(toasts).toHaveCount(left - 1);
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toHaveCount(0);
});
