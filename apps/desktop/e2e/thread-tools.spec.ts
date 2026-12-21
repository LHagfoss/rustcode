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
  await expect(row.getByText(title)).toBeVisible();

  await page.getByRole("button", { name: "New group", exact: true }).click();
  const field = page.getByRole("textbox", { name: "Group name" });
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
  const project = page.locator('[data-project-id="name:rustcode"]');
  await expect(project).toBeVisible();
  await expect(row).toHaveCount(1);
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Keep loose" }).click();
  await expect(page.locator('[data-project-id="unassigned"]').getByText(title)).toBeVisible();
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Show under project" }).click();
  await expect(project.getByText(title)).toBeVisible();
  await row.hover();
  await page.mouse.down();
  await page.mouse.move(10, 10, { steps: 5 });
  const loose = page.locator('[data-project-id="drop-loose-space"]');
  await loose.hover({ force: true });
  await expect(loose).toHaveAttribute("data-drop-into", "");
  await page.mouse.up();
  await expect(page.locator('[data-project-id="unassigned"]').getByText(title)).toBeVisible();
});

test("moves a workspace only through the explicit project menu", async ({ page }) => {
  const row = page.getByRole("button", { name: /^Give the settings panel a search field/ });
  await expect(row.getByText("rustcode", { exact: true })).toBeVisible();
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to project" }).hover();
  await page.getByRole("menuitem", { name: "website", exact: true }).click();
  await expect(row.getByText("website", { exact: true })).toBeVisible();
});

test("groups selected threads, inserts at the drop position and moves the group together", async ({
  page,
}) => {
  const first = page.locator('[data-row-id="mock-thread-1"]');
  const second = page.locator('[data-row-id="mock-thread-claude"]');
  const third = page.locator('[data-row-id="mock-thread-attempts"]');
  await first.click({ modifiers: ["Meta"] });
  await second.click({ modifiers: ["Meta"] });
  await second.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add to group" }).hover();
  await page.getByRole("menuitem", { name: "New group…" }).click();
  const field = page.getByRole("textbox", { name: "Group name" });
  await field.fill("Launch");
  await field.press("Enter");
  const group = page.locator('[data-project-id^="folder-"]').filter({ hasText: "Launch" });
  const rows = group.locator("[data-row-id]");
  await expect(rows).toHaveCount(2);
  await third.hover();
  await page.mouse.down();
  await first.hover({ force: true });
  await rows.nth(1).hover({ force: true, position: { x: 50, y: 5 } });
  const preview = page.locator("[data-drop-preview]");
  await expect(preview).toBeVisible();
  await page.mouse.up();
  await expect(preview).toBeHidden();
  await expect(rows.nth(1)).toHaveAttribute("data-row-id", "mock-thread-attempts");
  await expect(third.getByText("rustcode", { exact: true })).toBeVisible();
  await third.click();
  const heading = group.locator("[data-project-handle]");
  await heading.click();
  await expect(rows).toHaveCount(0);
  await expect(heading).toHaveAccessibleDescription("Contains the open thread");
  await expect(
    page.getByRole("main").getByRole("heading", { name: "Give the settings panel a search field" }),
  ).toBeVisible();
  await heading.click();
  await expect(rows).toHaveCount(3);
  const openActions = async (label: string) => {
    await page.locator("[data-project-handle]").filter({ hasText: label }).hover();
    await page.getByRole("button", { name: `Group actions for ${label}` }).click();
  };
  await openActions("Launch");
  await page.getByRole("menuitem", { name: "Pin group" }).click();
  await expect(group.locator("[data-row-id]")).toHaveCount(3);
  await openActions("Launch");
  await page.getByRole("menuitem", { name: "Unpin group" }).click();
  await third.dragTo(page.locator('[data-project-id="unassigned"]'), { targetPosition: { x: 50, y: 15 } });
  await expect(rows).toHaveCount(2);
  await expect(
    page.locator('[data-project-id="unassigned"]').getByText("Give the settings panel a search field"),
  ).toBeVisible();
  await openActions("Launch");
  await page.getByRole("menuitem", { name: "Rename group…" }).click();
  await field.fill("Flight");
  await field.press("Enter");
  await openActions("Flight");
  await page.getByRole("menuitem", { name: "Ungroup threads" }).click();
  await expect(page.locator('[data-project-id^="folder-"]')).toHaveCount(0);
  await expect(third).toBeVisible();
});

test("thread actions share the top row without moving the list or Settings", async ({ page }) => {
  const row = page.getByRole("button", { name: /^Give the settings panel a search field/ });
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  const list = page.getByRole("navigation", { name: "Thread list" });
  await expect(row).toBeVisible();
  const footer = await settings.boundingBox();
  const bounds = (await list.boundingBox())!;
  for (const action of ["snooze", "settled"]) {
    await row.hover();
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width / 2, page.viewportSize()!.height - 1);
    const target = page.locator(`[data-project-id="drop-${action}"]`);
    await expect(target).toBeVisible();
    await expect(target).not.toHaveAttribute("data-drop-into", "");
    const pin = (await page.locator('[data-project-id="drop-pin"]').boundingBox())!;
    const box = (await target.boundingBox())!;
    expect(box.y).toBe(pin.y);
    expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await expect(target).toHaveAttribute("data-drop-into", "");
    expect(await settings.boundingBox()).toEqual(footer);
    expect(await list.boundingBox()).toEqual(bounds);
    await page.mouse.up();
    if (action === "snooze") {
      await expect(page.getByRole("dialog", { name: "Snooze until" })).toBeVisible();
      await page.keyboard.press("Escape");
    } else {
      await expect(row).toBeHidden();
    }
  }
});
