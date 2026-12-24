import { expect, openThread, test } from "./fixtures";

test("Settings keeps focus when resizing a docked panel into a sheet", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 820 });
  await page.goto("/");
  await openThread(page, "Add the login form");
  await page.getByRole("button", { name: "Thread info", exact: true }).click();
  await expect(page.getByRole("complementary", { name: "Side panel" })).toBeVisible();

  await page.keyboard.press("Meta+,");
  const sections = page.getByLabel("Settings sections");
  await expect(sections).toBeFocused();
  await page.setViewportSize({ width: 800, height: 820 });
  const sheet = page.locator('#rc-side-panel[role="dialog"]');
  await expect(sheet).toBeAttached();
  await expect(sheet).toBeHidden();
  await expect(page.locator("#root")).toHaveJSProperty("inert", false);
  await expect(sections).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(sheet).toBeFocused();
  await expect(sheet.getByRole("tab", { name: "Thread info", selected: true })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Close panel", exact: true })).toBeVisible();
  await expect(page.locator("#root")).toHaveJSProperty("inert", true);
  await page.keyboard.press("Escape");
  await expect(page.locator("#root")).toHaveJSProperty("inert", false);
});
