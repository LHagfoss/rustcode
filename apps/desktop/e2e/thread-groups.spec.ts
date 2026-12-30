import { expect, test } from "./fixtures";

test("inline groups keep their placement, open state and members across view changes", async ({ page }) => {
  await page.goto("/");
  const first = page.locator('[data-row-id="mock-thread-1"]');
  const second = page.locator('[data-row-id="mock-thread-claude"]');
  const loose = page.locator('[data-row-id="mock-thread-attempts"]');
  await first.click({ modifiers: ["Meta"] });
  await second.click({ modifiers: ["Meta"] });
  await second.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add to group" }).hover();
  await page.getByRole("menuitem", { name: "New group…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Group name" }).fill("Launch");
  await dialog.getByRole("button", { name: "Star" }).click();
  await dialog.getByRole("button", { name: "Gold" }).click();
  await dialog.getByRole("button", { name: "Create group" }).click();
  const group = page.locator('[data-project-id^="folder-"]').filter({ hasText: "Launch" });
  const heading = group.locator("[data-project-handle]");
  const rows = group.locator("[data-row-id]");
  await expect(rows).toHaveCount(2);
  await heading.hover();
  await group.getByRole("button", { name: "New thread in group Launch" }).click();
  await dialog.getByRole("button", { name: /website/ }).click();
  await expect(page.getByRole("main").getByRole("button", { name: "Project folder: website" })).toBeVisible();
  await loose.click();
  await expect(heading).toHaveAttribute("aria-expanded", "true");
  await first.click();
  await heading.click();
  await expect(rows).toHaveCount(1);
  await expect(first).toBeVisible();
  await heading.click();
  await expect(rows).toHaveCount(2);
  await heading.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit group…" }).click();
  await expect(dialog.getByRole("button", { name: "Star" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByRole("button", { name: "Gold" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  const switchView = async () => {
    await page.getByRole("button", { name: "Filter threads" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Project folders" }).click();
  };
  await switchView();
  await expect(page.getByRole("button", { name: "New folder", exact: true })).toBeVisible();
  await switchView();
  await expect(rows).toHaveCount(2);
  await second.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove from group" }).click();
  await expect(rows).toHaveCount(1);
  await expect(
    page.locator('[data-project-id="unassigned"] [data-row-id="mock-thread-claude"]'),
  ).toBeVisible();
});
