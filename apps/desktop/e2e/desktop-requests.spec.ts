import { expect, expectBlockedComposer, openThread, test } from "./fixtures";

test("a running question has its own Stop while the desktop composer is blocked", async ({ page }) => {
  await page.goto("/");
  await openThread(page, "Bump the bun lockfile");
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("I have a question about testing");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const dock = page.getByRole("region", { name: "Pending requests" });
  await expect(dock).toContainText("Which test runner");
  await expectBlockedComposer(page);
  await expect(dock.getByRole("button", { name: "Cancel" })).toBeVisible();
  const stop = page.getByRole("button", { name: "Stop turn" });
  await expect(stop).toHaveCount(1);
  await dock.getByRole("button", { name: "Stop turn" }).click();
  await expect(page.getByRole("log")).toContainText("Stopped by you");
  await expect(dock).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  await expect(composer).toBeEditable();
});
