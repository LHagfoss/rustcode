import { expect, test } from "./fixtures";

test("sidebar search still opens when the background Settings preload fails", async ({ context, page }) => {
  const stylesheet = "**/assets/Settings-*.css";
  await context.route(stylesheet, (route) => route.fulfill({ status: 503 }));
  const response = page.waitForResponse(stylesheet);
  await page.goto("/");
  expect((await response).status()).toBe(503);

  await page.getByRole("button", { name: "Search threads", exact: true }).click();
  await expect(page.getByLabel("Search threads and actions")).toBeFocused();
});
