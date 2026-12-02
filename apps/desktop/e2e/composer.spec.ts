import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

function composer(page: import("@playwright/test").Page) {
  return page.getByRole("textbox", { name: "Message" });
}

test("lists slash commands and filters them as you type", async ({ page }) => {
  await composer(page).fill("/");
  const commands = page.getByRole("listbox", { name: "Commands" });
  await expect(commands.getByRole("option", { name: /^\/compact/ })).toBeVisible();
  await expect(commands.getByRole("option", { name: /^\/rename/ })).toBeVisible();

  await composer(page).fill("/comp");
  await expect(commands.getByRole("option", { name: /^\/compact/ })).toBeVisible();
  await expect(commands.getByRole("option", { name: /^\/rename/ })).toHaveCount(0);

  await composer(page).fill("");
  await expect(commands).toHaveCount(0);
});

test("opens the attach menu with files and new-thread actions", async ({ page }) => {
  await page.getByRole("button", { name: "Attach and more" }).click();
  const menu = page.getByRole("menu", { name: "Attach and more" });
  await expect(menu.getByRole("menuitem", { name: /^Attach Files or Images/ })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /^Send later/ })).toBeDisabled();

  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});

test("queues a message while the turn runs and stops the turn", async ({ page }) => {
  await composer(page).fill("Hello from e2e");
  await page.getByRole("button", { name: "Send" }).click();
  const main = page.locator("main");
  await expect(main.getByText("Allow edit src/app.ts?")).toBeVisible();
  const stop = page.getByRole("button", { name: "Stop turn" });
  await expect(stop).toBeVisible();

  await composer(page).fill("Then run the tests");
  await page.getByRole("button", { name: "Queue message" }).click();
  await expect(composer(page)).toHaveValue("");
  await expect(main.getByText("Then run the tests")).toBeVisible();

  await stop.click();
  await expect(page.getByRole("button", { name: "Stop turn" })).toHaveCount(0);
});

test("always allows an edit from the Grant menu", async ({ page }) => {
  await composer(page).fill("Hello from e2e");
  await page.getByRole("button", { name: "Send" }).click();
  const main = page.locator("main");
  await expect(main.getByText("Allow edit src/app.ts?")).toBeVisible();

  await main.getByRole("button", { name: "Allow for longer" }).click();
  await page
    .getByRole("menu", { name: "Allow for longer" })
    .getByRole("menuitem", { name: /^Always allow/ })
    .click();
  await expect(main.getByRole("button", { name: /^Approve/ })).toHaveCount(0);
  await expect(main.getByText("Done. I updated the greeting in src/app.ts")).toBeVisible();
});

test("declines an edit and the agent does not make it", async ({ page }) => {
  await composer(page).fill("Hello from e2e");
  await page.getByRole("button", { name: "Send" }).click();
  const main = page.locator("main");
  await expect(main.getByText("Allow edit src/app.ts?")).toBeVisible();

  await main.getByRole("button", { name: /^Decline/ }).click();
  await expect(main.getByRole("region", { name: "Answer sent" })).toContainText("Declined edit src/app.ts");
  await expect(main.getByRole("button", { name: /^Approve/ })).toHaveCount(0);
});

test("focuses the field from anywhere on the card's background", async ({ page }) => {
  await composer(page).fill("Draft");
  await page.locator("main").click({ position: { x: 5, y: 5 } });
  await expect(composer(page)).not.toBeFocused();

  const tray = page.locator("[data-rc-composer] .rc-composer-tray");
  const box = await tray.boundingBox();
  if (!box) throw new Error("the composer tray is not laid out");
  await tray.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect(composer(page)).toBeFocused();

  await page.locator("main").click({ position: { x: 5, y: 5 } });
  await page.getByRole("button", { name: "Attach and more" }).click();
  await expect(page.getByRole("menu", { name: "Attach and more" })).toBeVisible();
  await expect(composer(page)).not.toBeFocused();
});
