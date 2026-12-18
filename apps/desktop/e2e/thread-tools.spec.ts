import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("finds text in a thread and closes the find bar", async ({ page }) => {
  await page.getByRole("button", { name: /^Fix the composer focus ring/ }).click();
  const chat = page.getByRole("main", { name: "Chat" });
  await expect(chat.getByRole("heading", { name: "Fix the composer focus ring", level: 1 })).toBeVisible();

  await page.keyboard.press("Meta+f");
  const find = chat.getByRole("textbox", { name: "Find in thread" });
  await expect(find).toBeFocused();
  await find.fill("focus ring");
  await expect(chat.getByRole("button", { name: "Next match" })).toBeEnabled();

  await chat.getByRole("button", { name: "Close find" }).click();
  await expect(find).toHaveCount(0);
});

test("groups the thread list by project from the filter menu", async ({ page }) => {
  await page.getByRole("button", { name: "Filter threads" }).click();
  const menu = page.getByRole("menu", { name: "Filter threads" });
  const group = menu.getByRole("menuitemcheckbox", { name: "Group by project" });
  await expect(group).toHaveAttribute("aria-checked", "false");

  await group.click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Filter threads" }).click();
  await expect(menu.getByRole("menuitemcheckbox", { name: "Group by project" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

test("hides and restores the sidebar toolbar", async ({ page }) => {
  await page.getByRole("button", { name: "Filter threads" }).click();
  await page
    .getByRole("menu", { name: "Filter threads" })
    .getByRole("menuitem", { name: "Hide toolbar" })
    .click();

  await expect(page.getByRole("button", { name: "Filter threads" })).toHaveCount(0);
});

test("keeps full cards in project groups and files them independently of sort and workspace", async ({
  page,
}) => {
  const title = "Give the settings panel a search field";
  const row = page.getByRole("button", { name: new RegExp(`^${title}`) });
  await expect(row.getByText("rustcode", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Filter threads" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Group by project" }).click();
  await page.keyboard.press("Escape");
  await expect(row.getByText("rustcode", { exact: true })).toBeVisible();
  await expect(row.getByText("This Mac")).toBeVisible();

  await page.getByRole("button", { name: "New folder", exact: true }).click();
  const field = page.getByRole("textbox", { name: "Folder name" });
  await field.fill("Launch");
  await field.press("Enter");
  const folder = page.locator('[data-project-id^="folder-"]').filter({ hasText: "Launch" });
  await row.dragTo(folder.locator("[data-project-handle]"));
  await expect(folder.getByText(title)).toBeVisible();
  await page.getByRole("button", { name: "Sort threads" }).click();
  await page.getByRole("menuitemradio", { name: "Title" }).click();
  await expect(folder.getByText("rustcode", { exact: true })).toBeVisible();
  await page.reload();
  await expect(folder.getByText(title)).toBeVisible();
});

test("dragging from the flat list can move a thread to another project", async ({ page }) => {
  const row = page.getByRole("button", { name: /^Give the settings panel a search field/ });
  await expect(row.getByText("rustcode", { exact: true })).toBeVisible();
  await row.hover();
  await page.mouse.down();
  await page.mouse.move(230, 160, { steps: 4 });
  const target = page.locator('[data-project-id="name:website"]');
  await target.hover();
  await page.mouse.up();
  await expect(row.getByText("website", { exact: true })).toBeVisible();
  await expect(target).toHaveCount(0);
});
