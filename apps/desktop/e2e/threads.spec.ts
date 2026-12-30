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

test("detailed rows identify local and remote machines", async ({ page }) => {
  await expect(row(page, "Give the settings panel a search field")).toContainText("This Mac");
  await expect(row(page, "Draft the release notes")).toContainText("Lars's Linux box");
});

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
  await aside.getByRole("button", { name: "Settled", exact: true }).click();
  const rows = aside.getByRole("region", { name: "Settled" }).locator("[data-row-id]");
  await expect(rows).toHaveCount(9);
  const settled = row(page, "Add a dark mode toggle");
  await expect(settled).toBeVisible();

  await settled.click({ button: "right" });
  const settle = page.getByRole("menuitemcheckbox", { name: "Settle" });
  await expect(settle).toBeChecked();
  await settle.click();

  await expect(rows).toHaveCount(8);
  await aside.getByRole("button", { name: "Back to threads" }).click();
  await expect(
    aside.getByRole("region", { name: "Threads" }).getByText("Add a dark mode toggle"),
  ).toBeVisible();
});

test("a folded shelf keeps the open thread's row", async ({ page }) => {
  const shelf = sidebar(page).getByRole("button", { name: /^Settled/ });
  await shelf.click();
  await row(page, "Add a dark mode toggle").click();
  await sidebar(page).getByRole("button", { name: "Back to threads" }).click();

  await expect(shelf).toHaveAttribute("aria-expanded", "false");
  const rows = sidebar(page).getByRole("region", { name: "Settled" }).locator("[data-row-id]");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Add a dark mode toggle");
});

test("Settings opens from the sidebar's foot and its X closes it", async ({ page }) => {
  const aside = sidebar(page);
  await aside.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("region", { name: "Settings" })).toBeVisible();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings.getByRole("button", { name: "Statistics" })).toBeVisible();
  await expect.poll(() => settings.boundingBox()).toEqual({ x: 0, y: 0, ...page.viewportSize() });
  await settings.getByRole("button", { name: "Close Settings", exact: true }).click();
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
  const aside = sidebar(page);
  await aside.getByRole("button", { name: "Settled", exact: true }).click();
  const shelf = aside.getByRole("region", { name: "Settled" });
  await shelf.getByRole("button", { name: "Show 1 more" }).click();
  await expect(shelf.locator("[data-row-id]")).toHaveCount(11);
  await expect(shelf.getByText("Give the settings panel a search field")).toBeVisible();
  await expect(shelf.getByText("Review agent screenshots")).toBeVisible();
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

test("right-click outside custom menus suppresses the browser menu", async ({ page }) => {
  await expect(sidebar(page)).toBeVisible();
  const canceled = await page.evaluate(() => {
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    document.body.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(canceled).toBe(true);
  await expect(page.getByRole("menu")).toHaveCount(0);
});
