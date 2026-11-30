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
