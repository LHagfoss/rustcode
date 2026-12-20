import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

function sidebar(page: Page) {
  return page.getByRole("complementary", { name: "Threads" });
}

function row(page: Page, title: string) {
  return sidebar(page).locator("[data-glide-row]").filter({ hasText: title });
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
  await aside.getByRole("button", { name: "Settled 9" }).click();
  const settled = row(page, "Add a dark mode toggle");
  await expect(settled).toBeVisible();

  await settled.click({ button: "right" });
  const settle = page.getByRole("menuitemcheckbox", { name: "Settle" });
  await expect(settle).toBeChecked();
  await settle.click();

  await expect(aside.getByRole("button", { name: /^Settled 8/ })).toBeVisible();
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
  const rows = sidebar(page).getByRole("region", { name: "Settled" }).locator("[data-row-id]");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Add a dark mode toggle");
});

test("Settings opens from the sidebar's foot and its X closes it", async ({ page }) => {
  const aside = sidebar(page);
  await aside.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog.getByRole("button", { name: "Statistics" })).toBeVisible();
  await dialog.getByRole("button", { name: "Close Settings", exact: true }).click();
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
  await rowAction(page, "Bump the bun lockfile", "Mark for Review", "More");

  await expect(
    sidebar(page).getByRole("button", { name: /^Bump the bun lockfile, It waits for your review/ }),
  ).toBeVisible();
});

test("marks a thread unread", async ({ page }) => {
  await rowAction(page, "Bump the bun lockfile", "Mark Unread");

  await expect(
    sidebar(page).getByRole("button", {
      name: /^Bump the bun lockfile, It finished while you were elsewhere/,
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
  await expect(sidebar(page).getByRole("button", { name: "Settled 11" })).toBeVisible();
});

test("clears a selection of threads", async ({ page }) => {
  await pickTwo(page);
  await page.getByRole("button", { name: "Clear", exact: true }).click();

  await expect(page.getByText("2 selected")).toHaveCount(0);
  await expect(sidebar(page).getByRole("button", { name: /^Review agent screenshots/ })).toBeVisible();
});

test("the highlight follows the pointer and the open thread", async ({ page }) => {
  const list = sidebar(page).getByRole("navigation", { name: "Thread list" });
  const hover = list.locator('[data-glide-pill="hover"]');
  const open = list.locator('[data-glide-pill="current"]');
  const top = async (of: Locator) => Math.round((await of.boundingBox())?.y ?? -1);
  const on = async (pill: Locator, title: string) => {
    await expect(pill).toHaveAttribute("data-shown", "true", { timeout: 1_000 });
    await expect
      .poll(async () => (await top(pill)) - (await top(row(page, title))), { timeout: 2_000 })
      .toBe(0);
  };

  for (const title of ["Bump the bun lockfile", "Review agent screenshots"]) {
    await expect(async () => {
      await row(page, title).hover();
      await on(hover, title);
    }).toPass();
  }

  await row(page, "Review agent screenshots").click();
  await on(open, "Review agent screenshots");
  await expect(hover).toHaveAttribute("data-shown", "false");

  await row(page, "Bump the bun lockfile").click();
  await on(open, "Bump the bun lockfile");
  await page.mouse.move(900, 120);
  await expect(hover).toHaveAttribute("data-shown", "false");
});

test("thread tabs keep the current conversation when another tab closes and reopen it", async ({ page }) => {
  await row(page, "Bump the bun lockfile").click();
  const tabs = page.getByRole("navigation", { name: "Thread tabs" });
  await page.getByRole("button", { name: "New thread tab" }).click();
  await expect(tabs.getByText("New tab", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Start new thread", exact: true }).click();
  await expect(tabs.getByText("New thread", { exact: true })).toBeVisible();
  await tabs.getByRole("button", { name: "Close thread tab" }).click();
  await expect(tabs.getByText("Bump the bun lockfile")).toHaveCount(0);
  await page.getByRole("button", { name: "Reopen closed tab" }).click();
  await expect(tabs.getByRole("heading", { name: "Bump the bun lockfile" })).toBeVisible();
});

test("reorders tabs and reads a second thread beside the selected one", async ({ page }) => {
  await row(page, "Review agent screenshots").click();
  await row(page, "Bump the bun lockfile").click();
  const tabs = page.getByRole("navigation", { name: "Thread tabs" });
  const items = tabs.locator("[data-thread]");
  await expect(items.first()).toContainText("Review agent screenshots");
  await items.first().dragTo(items.last());
  await expect(items.first()).toContainText("Bump the bun lockfile");
  await tabs.getByRole("button", { name: "Open thread beside current thread" }).click();
  await expect(page.locator(".rc-peek")).toContainText("Review agent screenshots");
  await expect(tabs.getByRole("heading")).toHaveText("Bump the bun lockfile");
});

test("launches a tool, splits the pane, and closes the split without losing the chat", async ({ page }) => {
  await row(page, "Add the login form").click();
  await page.keyboard.press("Meta+t");
  const launcher = page.getByRole("region", { name: "New tab" });
  await launcher.getByRole("button", { name: "Changes", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Side panel" });
  await expect(panel.getByRole("tab", { name: "Changes" })).toBeVisible();
  await panel.getByRole("button", { name: "Split pane down" }).click();
  const bottom = panel.getByRole("region", { name: "Lower pane" });
  await expect(bottom.getByRole("tab", { name: "Thread info" })).toBeVisible();
  await bottom.getByRole("button", { name: "Add tool tab" }).click();
  await page.getByRole("menuitem", { name: "Issues", exact: true }).click();
  await bottom.getByRole("tab", { name: "Issues" }).dragTo(panel.getByRole("tab", { name: "Changes" }));
  await expect(
    panel.getByRole("region", { name: "Tool pane" }).getByRole("tab", { name: "Issues" }),
  ).toHaveAttribute("aria-selected", "true");
  await bottom.getByRole("button", { name: "Close Thread info tab" }).click();
  await expect(bottom).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Add the login form", level: 1 })).toBeVisible();
});
