import { expect, test } from "./fixtures";

test("compacts an open group only while dragging it", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "rustcode.sidebar.threadFolders",
      JSON.stringify([
        { key: "folder-a", label: "Launch", ids: ["mock-thread-1"] },
        { key: "folder-b", label: "Website", ids: ["mock-thread-claude"] },
      ]),
    );
    localStorage.setItem("rustcode.sidebar.folded", JSON.stringify(["project:folder-b"]));
  });
  await page.goto("/");
  const group = page.locator('[data-project-id="folder-a"]');
  const row = group.locator('[data-row-id="mock-thread-1"]');
  const handle = group.locator("[data-project-handle]");
  const first = page.locator('[data-project-id^="folder-"]').first();
  await expect(row).toBeVisible();
  for (const cancel of [true, false]) {
    await handle.hover();
    const box = (await handle.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 1.9);
    await expect(row).toBeHidden();
    await expect(page.locator("[data-drop-preview]")).toBeVisible();
    if (cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(row).toBeVisible();
    await expect(first).toHaveAttribute("data-project-id", cancel ? "folder-a" : "folder-b");
    await expect(page.locator("[data-drop-preview]")).toBeHidden();
  }
});
