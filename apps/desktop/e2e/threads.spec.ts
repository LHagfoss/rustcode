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

/** The row's actions button shows only while the row is hovered, so hover until it is there. */
async function startRename(page: Page, title: string) {
  const target = row(page, title);
  await expect(async () => {
    await target.hover();
    await target.getByRole("button", { name: /^Actions for/ }).click({ timeout: 1_000 });
  }).toPass();
  await page.getByRole("menuitem", { name: "Rename…" }).click();
}

test("renames a thread in place from its actions menu", async ({ page }) => {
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

test("pins a thread to the top of the list", async ({ page }) => {
  await row(page, "Bump the bun lockfile").click({ button: "right" });
  await page.getByRole("menuitemcheckbox", { name: "Pin" }).click();

  await row(page, "Bump the bun lockfile").click({ button: "right" });
  await expect(page.getByRole("menuitemcheckbox", { name: "Pin" })).toBeChecked();
});
