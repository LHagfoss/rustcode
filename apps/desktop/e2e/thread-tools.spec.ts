import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("rustcode.sidebar.projectFolders", "true"));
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

test.describe("legacy project headings", () => {
  test.use({
    storageState: async ({ baseURL }, use) => {
      if (!baseURL) throw new Error("Project migration needs the app origin");
      await use({
        cookies: [],
        origins: [
          {
            origin: new URL(baseURL).origin,
            localStorage: [{ name: "rustcode.sidebar.groupByProject", value: "true" }],
          },
        ],
      });
    },
  });

  test("migrates project headings to editable folders once", async ({ page }) => {
    const imported = page
      .locator('[data-project-id^="folder-"]')
      .filter({ has: page.locator("[data-project-handle]").filter({ hasText: "rustcode" }) });
    await expect(imported).toHaveCount(1);
    await expect(page.locator('[data-project-id^="name:"]')).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("rustcode.sidebar.groupByProject")))
      .toBe("false");
    await page.reload();
    await expect(imported).toHaveCount(1);
    await page.getByRole("button", { name: "Thread options" }).click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Group by project" })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "Repository visibility" }).hover();
    const repo = page.getByRole("menuitemcheckbox", { name: "rustcode", exact: true });
    const menu = page.getByRole("menu", { name: "Thread options", exact: true });
    const width = await menu.evaluate((element) => element.getBoundingClientRect().width);
    await repo.click();
    await expect(repo).not.toBeChecked();
    await expect(menu.getByText(/Show hidden on this computer \(\d+\)/)).toBeVisible();
    expect(await menu.evaluate((element) => element.getBoundingClientRect().width)).toBe(width);
    await repo.click();
    await expect(repo).toBeChecked();
  });
});

test("hides and restores the sidebar toolbar", async ({ page }) => {
  await page.getByRole("button", { name: "Thread options" }).click();
  await page
    .getByRole("menu", { name: "Thread options" })
    .getByRole("menuitem", { name: "Hide toolbar" })
    .click();

  await expect(page.getByRole("button", { name: "Thread options" })).toHaveCount(0);
  const search = page.getByRole("button", { name: "Search threads", exact: true });
  await expect(search).toHaveCount(0);
  await page.keyboard.press("Meta+k");
  await page.getByLabel("Search threads and actions").fill("Sidebar: Toolbar");
  await page.getByRole("dialog").getByText("Sidebar: Toolbar", { exact: true }).click();
  await expect(search).toBeVisible();
  await expect(page.getByRole("button", { name: "Thread options" })).toBeVisible();
});

test("keeps full cards in imported folders and files them independently of sort and workspace", async ({
  page,
}) => {
  const title = "Give the settings panel a search field";
  const row = page.getByRole("button", { name: new RegExp(`^${title}`) });
  await expect(row.getByText("rustcode", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Thread options" }).click();
  await page.getByRole("menuitem", { name: "Create folders from repositories" }).click();
  await page.keyboard.press("Escape");
  await expect(row.getByText("rustcode", { exact: true })).toBeVisible();
  await expect(row.getByText(title)).toBeVisible();

  await page.getByRole("button", { name: "New folder", exact: true }).click();
  const field = page.getByRole("textbox", { name: "Folder name" });
  await field.fill("Launch");
  await field.press("Enter");
  const folder = page.locator('[data-project-id^="folder-"]').filter({ hasText: "Launch" });
  await row.dragTo(folder.locator("[data-project-handle]"));
  await expect(folder.getByText(title)).toBeVisible();
  await page.getByRole("button", { name: "Thread options" }).click();
  await page.getByRole("menuitem", { name: "Sort threads" }).hover();
  await page.getByRole("menuitemradio", { name: "Title" }).click();
  await expect(folder.getByText("rustcode", { exact: true })).toBeVisible();
  await page.reload();
  await expect(folder.getByText(title)).toBeVisible();
  const project = page
    .locator('[data-project-id^="folder-"]')
    .filter({ has: page.locator("[data-project-handle]").filter({ hasText: "rustcode" }) });
  await expect(project).toBeVisible();
  await expect(row).toHaveCount(1);
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove from folder" }).click();
  await expect(page.locator('[data-project-id="unassigned"]').getByText(title)).toBeVisible();
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add to folder" }).hover();
  await page.getByRole("menuitem", { name: "rustcode", exact: true }).click();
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

test("keyboard filing into a closed folder returns focus to its header", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([{ key: "folder-b", label: "Work queue", ids: [] }]),
    );
    localStorage.setItem("rustcode.sidebar.folded", JSON.stringify(["project:folder-b"]));
  });
  await page.reload();
  const folder = page.locator('[data-project-id="folder-b"]');
  const header = folder.locator("[data-project-handle]");
  await expect(header).toBeHidden();
  const row = '[data-row-id="mock-thread-claude"]';
  await page.locator(row).press("Shift+F10");
  const add = page.getByRole("menuitem", { name: "Add to folder" });
  await expect(add).toBeVisible();
  await page.keyboard.press("a");
  await expect(add).toBeFocused();
  await page.keyboard.press("ArrowRight");
  const destination = page.getByRole("menuitem", { name: "Work queue" });
  await expect(destination).toBeVisible();
  await page.keyboard.press("w");
  await expect(destination).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await expect(folder.locator(row)).toBeVisible();
  await expect(header).toBeFocused();
});

test("filing into a closed folder keeps the remaining source threads visible", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([
        { key: "folder-a", label: "Launch", ids: ["mock-thread-claude", "mock-thread-attempts"] },
        { key: "folder-b", label: "Website", ids: ["mock-thread-1"] },
      ]),
    );
    localStorage.setItem("rustcode.sidebar.folded", JSON.stringify(["project:folder-a"]));
  });
  await page.reload();
  const launch = page.locator('[data-project-id="folder-a"]');
  const website = page.locator('[data-project-id="folder-b"]');
  await launch.locator("[data-project-handle]").click();
  const target = website.locator("[data-project-handle]");
  await expect(target).toHaveAttribute("aria-expanded", "false");
  const source = launch.locator('[data-row-id="mock-thread-claude"]');
  await source.hover();
  const box = (await source.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(box.x + 20, box.y + 10);
  await target.hover();
  await expect(website).toHaveAttribute("data-drop-into", "");
  await page.mouse.up();
  await expect(website.locator('[data-row-id="mock-thread-claude"]')).toBeVisible();
  await expect(launch.locator('[data-row-id="mock-thread-attempts"]')).toBeVisible();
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
  await page.getByRole("menuitem", { name: "Add to folder" }).hover();
  await page.getByRole("menuitem", { name: "New folder…" }).click();
  const field = page.getByRole("textbox", { name: "Folder name" });
  await field.fill("Launch");
  await field.press("Enter");
  const group = page.locator('[data-project-id^="folder-"]').filter({ hasText: "Launch" });
  const rows = group.locator("[data-row-id]");
  await expect(rows).toHaveCount(2);
  await third.hover();
  const insertBefore = (await rows.nth(1).boundingBox())!;
  await page.mouse.down();
  await first.hover({ force: true });
  await page.mouse.move(insertBefore.x + 50, insertBefore.y + 5);
  const preview = page.locator("[data-drop-preview]");
  await expect(preview).toBeVisible();
  await page.mouse.up();
  await expect(preview).toBeHidden();
  await expect(rows.nth(1)).toHaveAttribute("data-row-id", "mock-thread-attempts");
  await expect(third.getByText("rustcode", { exact: true })).toBeVisible();
  await third.click();
  const heading = group.locator("[data-project-handle]");
  await heading.click();
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute("data-row-id", "mock-thread-attempts");
  await expect(rows).toHaveAttribute("aria-current", "page");
  await expect(heading).toHaveAccessibleDescription("Contains the open thread");
  await expect(
    page.getByRole("main").getByRole("heading", { name: "Give the settings panel a search field" }),
  ).toBeVisible();
  await heading.click();
  await expect(rows).toHaveCount(3);
  const openActions = async (label: string) => {
    await page.locator("[data-project-handle]").filter({ hasText: label }).hover();
    await page.getByRole("button", { name: `Folder actions for ${label}` }).click();
  };
  await openActions("Launch");
  const actions = page.getByRole("menuitem");
  await expect(page.getByRole("menuitem", { name: "Pin folder" })).toBeVisible();
  const labels = await actions.allTextContents();
  await page.keyboard.press("Escape");
  await heading.click({ button: "right" });
  await expect(actions).toHaveText(labels);
  await expect(heading).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("menuitem", { name: "Pin folder" }).click();
  await expect(group.locator("[data-row-id]")).toHaveCount(3);
  await openActions("Launch");
  await page.getByRole("menuitem", { name: "Unpin folder" }).click();
  await third.dragTo(page.locator('[data-project-id="unassigned"]'), { targetPosition: { x: 50, y: 15 } });
  await expect(rows).toHaveCount(2);
  await expect(
    page.locator('[data-project-id="unassigned"]').getByText("Give the settings panel a search field"),
  ).toBeVisible();
  await openActions("Launch");
  await page.getByRole("menuitem", { name: "Rename folder…" }).click();
  await field.fill("Flight");
  await field.press("Enter");
  const deleteFolder = async () => {
    await openActions("Flight");
    await page.getByRole("menuitem", { name: "Delete folder" }).click();
  };
  const confirmation = page.getByRole("alertdialog", { name: "Delete folder “Flight”?" });
  await deleteFolder();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  const flight = page.locator('[data-project-id^="folder-"]').filter({ hasText: "Flight" });
  const handle = flight.locator("[data-project-handle]");
  if ((await handle.getAttribute("aria-expanded")) === "false") await handle.click();
  await expect(flight.locator("[data-row-id]")).toHaveCount(2);
  await deleteFolder();
  await confirmation.getByRole("button", { name: "Delete folder" }).click();
  await expect(page.locator('[data-project-id^="folder-"]')).toHaveCount(0);
  await expect(third).toBeVisible();
});

test("dragging a thread keeps the sidebar headings in place without an action bar", async ({ page }) => {
  const row = page.locator('[data-row-id="mock-thread-attempts"]');
  const folders = page.getByRole("button", { name: "New folder", exact: true });
  const threads = page.locator('[data-drop-section="threads"]');
  await row.hover();
  const heading = await folders.boundingBox();
  const top = (await threads.boundingBox())!.y;
  await page.mouse.down();
  await page.mouse.move(10, 10, { steps: 5 });
  await expect(row).toBeHidden();
  await expect(page.locator('[data-project-id^="drop-"]')).toHaveCount(0);
  await expect(folders).toBeVisible();
  expect(await folders.boundingBox()).toEqual(heading);
  expect((await threads.boundingBox())!.y).toBe(top);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(row).toBeVisible();
});

test("an uploaded project icon survives full preference storage, reload and reset", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([{ key: "folder-a", label: "Launch", ids: ["mock-thread-1"] }]),
    );
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("rustcode.sidebar.projectIcon."))
        throw new DOMException("Full", "QuotaExceededError");
      write.call(this, key, value);
    };
  });
  await page.reload();
  const folder = page.locator('[data-project-id="folder-a"]');
  const row = folder.locator('[data-row-id="mock-thread-1"]');
  const dialog = page.locator("[data-project-icon-editor]");
  const open = async () => {
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Set project icon…" }).click();
  };
  await open();
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "mark.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32"/></svg>',
    ),
  });
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const mark = row.locator('img[src^="data:image/png;base64,"]');
  await expect(mark).toBeVisible();
  await page.reload();
  await expect(mark).toBeVisible();
  const heading = folder.locator("[data-project-handle]");
  await expect(heading.locator("img")).toHaveCount(0);
  await heading.click();
  await heading.click({ button: "right" });
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("menuitem", { name: "Rename folder…" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Set project icon…" })).toHaveCount(0);
  await expect(heading.locator("img")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await heading.click();
  await open();
  await dialog.getByRole("button", { name: "Reset to initials" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(mark).toHaveCount(0);
});

test("F6 skips folder controls and row navigation survives rename", async ({ page }) => {
  await expect(page.getByRole("button", { name: "New folder", exact: true })).toBeVisible();
  const rows = page.locator("nav [data-row-id]");
  await page.locator("[data-rc-field]").first().focus();
  await page.keyboard.press("F6");
  const focused = page.locator("nav [data-row-id]:focus");
  await expect(focused).toHaveCount(1);
  const start = await focused.getAttribute("data-row-id");
  await page.keyboard.press("ArrowDown");
  await expect(focused).not.toHaveAttribute("data-row-id", start ?? "");
  const next = page.locator(`nav [data-row-id="${await focused.getAttribute("data-row-id")}"]`);
  await expect(next).toBeFocused();
  await expect(next).toHaveCSS("outline-style", "solid");
  for (const key of ["Escape", "Enter"]) {
    await page.keyboard.press("F2");
    await page.getByLabel("Thread title", { exact: true }).press(key);
    await expect(next).toBeFocused();
  }
  await page.keyboard.press("End");
  await expect(page.locator("nav button[aria-expanded]").last()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const handle = page.getByRole("separator", { name: "Resize sidebar" });
  await expect(handle).toBeFocused();
  const width = Number(await handle.getAttribute("aria-valuenow"));
  await handle.press("ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", String(width + 10));
  await handle.press("ArrowUp");
  await page.keyboard.press("Home");
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("Shift+ArrowDown");
  await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
});

test("Tab scopes just one palette search", async ({ page }) => {
  await page.getByLabel("Search threads", { exact: true }).click();
  const input = page.getByLabel("Search threads and actions");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  for (const checked of [true, false, true]) {
    await input.press("Tab");
    await palette.getByRole("button", { name: "Filter threads" }).click();
    const item = page.getByRole("menuitemcheckbox", { name: "Only rustcode" });
    await expect(item).toHaveAttribute("aria-checked", String(checked));
    await item.press("Escape");
    await expect(item).toHaveCount(0);
  }
  await input.fill("pricing");
  await page.getByRole("button", { name: "Search all projects" }).click();
  await expect(page.getByRole("option", { name: /pricing/ })).toBeVisible();
  await input.press("Tab");
  await input.press("Escape");
  const list = page.getByRole("navigation", { name: "Thread list" });
  await expect(list.getByRole("button", { name: /Tidy the pricing/ })).toBeVisible();
});

test("palette exposes unavailable commands", async ({ page }) => {
  await page.getByLabel("Search threads", { exact: true }).click();
  await page.getByLabel("Search threads and actions").fill("copy thread link");
  const row = page.getByRole("option", { name: /Copy thread link/ });
  await expect(row).toHaveAttribute("aria-disabled", "true");
  await expect(row).toContainText("Select a thread");
});
