import { expect, test } from "./fixtures";

test.use({ serviceWorkers: "block" });

test("keeps local threads available when folder sync cannot load", async ({ page }) => {
  await page.route("**/assets/folderSync-*.js", (route) => route.abort());
  await page.goto("/");
  await expect(page.getByText("Could not load folder sync. Reload to try again.")).toBeVisible();
  await page.getByRole("button", { name: /^Fix the composer focus ring/ }).click();
  await expect(page.getByRole("heading", { name: "Fix the composer focus ring" })).toBeVisible();
});
