import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

function sidebar(page: Page) {
  return page.getByRole("complementary", { name: "Threads" });
}

function row(page: Page, title: string) {
  return sidebar(page).locator("[data-sidebar-hover]").filter({ hasText: title });
}

async function startRename(page: Page, title: string) {
  const target = row(page, title);
  await target.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename…" }).click();
}

test("renames a thread in place from its menu", async ({ page }) => {
  await startRename(page, "Bump the bun lockfile");

  const title = sidebar(page).getByLabel("Thread title");
  await expect(title).toBeFocused();
  await title.fill("Bump every lockfile");
  await title.press("Enter");

  await expect(title).toHaveCount(0);
  await expect(sidebar(page).getByText("Bump every lockfile")).toBeVisible();
  await expect(sidebar(page).getByText("Bump the bun lockfile")).toHaveCount(0);
});

test("cancels a rename with Escape", async ({ page }) => {
  await startRename(page, "Bump the bun lockfile");

  const title = sidebar(page).getByLabel("Thread title");
  await title.fill("Never saved");
  await title.press("Escape");
  await expect(title).toHaveCount(0);
  await expect(sidebar(page).getByText("Bump the bun lockfile")).toBeVisible();
  await expect(sidebar(page).getByText("Never saved")).toHaveCount(0);
});

test("unsettles a settled thread back into the list", async ({ page }) => {
  const aside = sidebar(page);
  await aside.getByRole("button", { name: "Settled 8" }).click();
  const settled = row(page, "Add a dark mode toggle");
  await expect(settled).toBeVisible();

  await settled.click({ button: "right" });
  const settle = page.getByRole("menuitemcheckbox", { name: "Settle" });
  await expect(settle).toBeChecked();
  await settle.click();

  await expect(aside.getByRole("button", { name: /^Settled 7/ })).toBeVisible();
  await expect(
    aside.getByRole("region", { name: "Threads" }).getByText("Add a dark mode toggle"),
  ).toBeVisible();
});

test("a folded shelf keeps the open thread's row", async ({ page }) => {
  const shelf = sidebar(page).getByRole("button", { name: /^Settled/ });
  await shelf.click();
  await row(page, "Add a dark mode toggle").click();
  await shelf.click();

  await expect(shelf).toHaveAttribute("aria-expanded", "false");
  const rows = sidebar(page).getByRole("region", { name: "Settled" }).locator("[data-sidebar-hover]");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Add a dark mode toggle");
});

test("Settings opens from the sidebar's foot and Back closes it", async ({ page }) => {
  const aside = sidebar(page);
  await aside.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  await aside.getByRole("button", { name: "Back", exact: true }).click();
  await expect(aside.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
});

test("pins a thread to the top of the list", async ({ page }) => {
  await row(page, "Bump the bun lockfile").click({ button: "right" });
  await page.getByRole("menuitemcheckbox", { name: "Pin" }).click();

  await row(page, "Bump the bun lockfile").click({ button: "right" });
  await expect(page.getByRole("menuitemcheckbox", { name: "Pin" })).toBeChecked();
});

async function rowAction(page: Page, title: string, item: string, submenu?: string) {
  const target = row(page, title);
  await target.click({ button: "right" });
  if (submenu) await page.getByRole("menuitem", { name: submenu }).hover();
  await page
    .getByRole("menuitem", { name: item })
    .or(page.getByRole("menuitemcheckbox", { name: item }))
    .click();
}

test("moves a thread to the Trash after asking", async ({ page }) => {
  await rowAction(page, "Give the settings panel a search field", "Move to Trash");
  const confirm = page.getByRole("alertdialog", { name: "Move this thread to the Trash?" });
  await confirm.getByRole("button", { name: "Move to Trash" }).click();

  await expect(confirm).toHaveCount(0);
  await expect(row(page, "Give the settings panel a search field")).toHaveCount(0);
});

test("keeps a thread when the Trash question is dismissed", async ({ page }) => {
  await rowAction(page, "Give the settings panel a search field", "Move to Trash");
  const confirm = page.getByRole("alertdialog", { name: "Move this thread to the Trash?" });
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");

  await expect(confirm).toHaveCount(0);
  await expect(row(page, "Give the settings panel a search field")).toBeVisible();
});

test("marks a thread for review", async ({ page }) => {
  await rowAction(page, "Draft the release notes", "Mark for Review", "More");

  await expect(
    sidebar(page).getByRole("button", { name: /^Draft the release notes, It waits for your review/ }),
  ).toBeVisible();
});

test("marks a thread unread", async ({ page }) => {
  await rowAction(page, "Fix the flaky CI job", "Mark Unread");

  await expect(
    sidebar(page).getByRole("button", {
      name: /^Fix the flaky CI job, It finished while you were elsewhere/,
    }),
  ).toBeVisible();
});

async function pickTwo(page: Page) {
  await sidebar(page)
    .getByRole("button", { name: /^Give the settings panel a search field/ })
    .click({ modifiers: ["Meta"] });
  await sidebar(page)
    .getByRole("button", { name: /^Review agent screenshots/ })
    .click({ modifiers: ["Meta"] });
  await expect(page.getByText("2 selected")).toBeVisible();
}

test("settles two picked threads at once", async ({ page }) => {
  await pickTwo(page);
  await page.getByRole("button", { name: "Settle", exact: true }).last().click();

  await expect(page.getByText("2 selected")).toHaveCount(0);
  await expect(sidebar(page).getByRole("button", { name: "Settled 10" })).toBeVisible();
});

test("clears a selection of threads", async ({ page }) => {
  await pickTwo(page);
  await page.getByRole("button", { name: "Clear", exact: true }).click();

  await expect(page.getByText("2 selected")).toHaveCount(0);
  await expect(sidebar(page).getByRole("button", { name: /^Review agent screenshots/ })).toBeVisible();
});
