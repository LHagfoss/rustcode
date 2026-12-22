import { expect, test } from "./fixtures";

test("sidebar search still opens when the background Settings preload fails", async ({ page }) => {
  await page.addInitScript(() => {
    document.addEventListener(
      "load",
      (event) => {
        const link = event.target;
        if (!(link instanceof HTMLLinkElement) || !/\/Settings-.*\.css$/.test(link.href)) return;
        event.stopImmediatePropagation();
        link.dispatchEvent(new Event("error"));
      },
      true,
    );
  });
  const warning = page.waitForEvent(
    "console",
    (message) => message.type() === "warning" && message.text().includes("Background preload failed"),
  );
  await page.goto("/");
  await warning;

  await page.getByRole("button", { name: "Search threads", exact: true }).click();
  await expect(page.getByLabel("Search threads and actions")).toBeFocused();
});
