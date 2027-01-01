import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const SECTIONS = [
  "General",
  "Chat",
  "Permissions",
  "Appearance",
  "Keyboard",
  "Harnesses",
  "Delegation",
  "MCP Servers",
  "Skills",
  "Connections",
  "Voice & computer use",
  "Machines",
  "Remote access",
  "Outside agents",
  "Usage",
  "Statistics",
  "Diagnostics",
  "About",
];

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

async function openSection(page: Page, name: string) {
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  if (!(await nav.isVisible())) await page.getByRole("button", { name: "Settings", exact: true }).click();
  await nav.getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("main", { name }).getByRole("heading", { name, level: 1 })).toBeVisible();
}

async function closeSettings(page: Page) {
  await page.getByRole("textbox", { name: "Search settings" }).focus();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toHaveCount(0);
}

test("opens every Settings section without a page error", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const name of SECTIONS) await openSection(page, name);
  expect(errors).toEqual([]);
});

test("the scope pill opens both choices beside the page title", async ({ page }) => {
  await openSection(page, "General");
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
  await openSection(page, "General");
  const search = page.getByRole("textbox", { name: "Search settings" });
  await search.fill("workflows");
  await search.press("Enter");
  const workflows = page.getByRole("button", { name: "Workflows", exact: true });
  await expect(workflows).toHaveAttribute("aria-expanded", "true");
  await workflows.click();
  await expect(workflows).toHaveAttribute("aria-expanded", "false");
});

test("Machines links to the computers and keeps the network map folded", async ({ page }) => {
  await openSection(page, "Machines");
  const main = page.getByRole("main", { name: "Machines" });
  const map = main.getByText("Network map", { exact: true });
  const fit = main.getByRole("button", { name: "Fit to view" });
  await expect(fit).toBeHidden();
  await map.click();
  await expect(fit).toBeDisabled();
  await main.getByRole("button", { name: "Zoom in" }).click();
  await expect(fit).toBeEnabled();
  await fit.click();
  await expect(fit).toBeDisabled();
  await map.click();
  await expect(fit).toBeHidden();
  await main.getByRole("button", { name: "Open Machines" }).click();
  await expect(main.getByRole("button", { name: "Settings for This Mac" })).toBeVisible();
});

test("a new thread starts with the default access chosen in Settings", async ({ page }) => {
  await openSection(page, "Permissions");
  await page.getByRole("radio", { name: /^Auto-edit/ }).check();
  await closeSettings(page);
  await expect(page.getByRole("button", { name: /^Permissions: Auto-edit/ })).toBeVisible();
});

test("rebinds the command palette's shortcut and resets it", async ({ page }) => {
  await openSection(page, "Keyboard");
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

  await openSection(page, "Keyboard");
  await main.getByRole("button", { name: "Reset Command palette: threads, actions to default" }).click();
  await expect(
    main.getByRole("button", { name: "Command palette: threads, actions: ⌘K. Change it" }),
  ).toBeVisible();
});

test("revokes a remembered approval", async ({ page }) => {
  await openSection(page, "Permissions");
  const main = page.getByRole("main", { name: "Permissions" });
  await expect(main.getByText("bun test")).toBeVisible();
  await main.getByRole("button", { name: "Revoke" }).click();
  await expect(main.getByText("bun test")).toHaveCount(0);
});

test("search reopens a folded section and focuses the requested setting", async ({ page }) => {
  await openSection(page, "General");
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
  await expect(threshold).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Escape");
  const opener = page.getByRole("button", { name: "Settings", exact: true });
  await expect(opener).toBeFocused();
  await expect(opener).toHaveCSS("outline-style", "solid");
});

test("expands advanced settings inline and closes Settings with one Esc", async ({ page }) => {
  await openSection(page, "General");
  const main = page.getByRole("main", { name: "General" });
  const summary = main.locator("summary").filter({ hasText: "Context & cleanup" });
  await expect(summary).toBeVisible();
  await expect(main.getByText("Auto-compact", { exact: true })).toBeHidden();
  await summary.click();
  await expect(main.getByText("Auto-compact", { exact: true })).toBeVisible();

  const toasts = page.locator("[data-toast]:not([class*=rc-toast-out])");
  await expect(toasts).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toHaveCount(0);
});

test("visual choices support arrow keys and settings search", async ({ page }) => {
  await openSection(page, "Chat");
  const width = page.getByRole("radiogroup", { name: "Chat width" });
  await width.getByRole("radio", { name: "Comfortable" }).click();
  await page.keyboard.press("ArrowRight");
  await expect(width.getByRole("radio", { name: "Wide" })).toBeChecked();
  const search = page.getByRole("textbox", { name: "Search settings" });
  await search.fill("Toast position");
  await search.press("Enter");
  const position = page.getByRole("radiogroup", { name: "Toast position" });
  await expect(position).toBeVisible();
  await position.getByRole("radio", { name: "Bottom left" }).click();
  await expect(position.getByRole("radio", { name: "Bottom left" })).toBeChecked();
  const summary = page.locator("summary").filter({ hasText: "In-app notices" });
  await summary.click();
  await expect(summary).toContainText("Bottom left");
});

test("filtering includes fixed shortcuts and global search clears a conflicting filter", async ({ page }) => {
  await openSection(page, "Keyboard");
  const main = page.getByRole("main", { name: "Keyboard" });
  const filter = main.getByLabel("Filter shortcuts");
  await filter.fill("New line");
  await expect(main.getByText("New line", { exact: true })).toBeVisible();
  await expect(main.getByText(/No shortcut matches/)).toHaveCount(0);
  const search = page.getByRole("textbox", { name: "Search settings" });
  await search.fill("Answer an approval");
  await search.press("Enter");
  await expect(filter).toHaveValue("");
  await expect(main.getByText("Answer an approval", { exact: true })).toBeVisible();
});

test("search reveals controls inside nested background options", async ({ page }) => {
  await openSection(page, "Appearance");
  const search = page.getByRole("textbox", { name: "Search settings" });
  await search.fill("Speed");
  await search.press("Enter");
  await expect(page.getByRole("slider", { name: "Live background speed" })).toBeFocused();
});

test("the skill location and Create action fit in a narrow window", async ({ page }) => {
  await page.setViewportSize({ width: 840, height: 900 });
  await openSection(page, "Skills");
  const main = page.getByRole("main", { name: "Skills" });
  await main.getByRole("button", { name: "New skill", exact: true }).click();
  await main.getByRole("textbox", { name: "Skill name" }).fill("example");
  await expect(main.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
  await expect.poll(() => main.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await main.getByRole("button", { name: "Cancel", exact: true }).click();
});

test("opens Settings pages by name and moves between them from the keyboard", async ({ page }) => {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav).toBeFocused();
  await page.keyboard.press("Home");
  await expect(nav.getByRole("button", { name: "General", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  const chat = nav.getByRole("button", { name: "Chat", exact: true });
  await expect(chat).toHaveAttribute("aria-current", "page");
  await expect(chat).toBeFocused();
  await expect(chat).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("End");
  await expect(nav.getByRole("button", { name: "About", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(nav.getByRole("button", { name: "Diagnostics", exact: true })).toBeFocused();

  const search = nav.getByRole("textbox", { name: "Search settings" });
  for (const name of ["Appearance", "Permissions", "Keyboard"]) {
    await search.fill(name.toLowerCase());
    await expect(nav.getByRole("option").first()).toHaveAccessibleName(`${name} Settings page`);
    await search.press("Enter");
    await expect(page.getByRole("main", { name }).getByRole("heading", { name, level: 1 })).toBeFocused();
  }
  await page.keyboard.press("F6");
  await expect(search).toBeFocused();
  await search.press("ArrowDown");
  await expect(nav.getByRole("button", { name: "Keyboard", exact: true })).toBeFocused();
  await search.fill("Tab moves focus");
  await search.press("Enter");
  await expect(page.getByRole("switch", { name: "Tab moves focus between controls" })).toBeFocused();
});

test("returns to the Settings opener after a long visit and after reopening", async ({ page }) => {
  const opener = page.getByRole("button", { name: "Settings", exact: true });
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await opener.click();
  await expect(nav).toBeFocused();
  await page.keyboard.press("Home");
  for (let i = 0; i < 9; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(nav).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});
