import { draftOf, expect, test } from "./fixtures";

const title = "Give the settings panel a search field";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
  await expect(page.getByRole("log", { name: title }).getByText(/Each setting carries/)).toBeVisible();
  await page.setViewportSize({ width: 1512, height: 700 });
});

test("opens only the selected reply text in a side chat draft", async ({ page }) => {
  const parent = page.getByRole("log", { name: title });
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Keep this draft");
  await page.locator('main input[type="file"]').setInputFiles({
    name: "context.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Parent context"),
  });
  const attachment = page.getByRole("button", { name: "Remove context.txt" });
  await expect(attachment).toBeVisible();

  await parent.evaluate((el) => el.scrollTo(0, 60));
  await parent.getByText(/^It now matches section headings/).dblclick({ position: { x: 5, y: 8 } });
  const selection = await page.evaluate(() => getSelection()?.toString());
  expect(selection).toBe("It");
  const original = await parent.evaluate((el) => el.scrollTop);
  expect(original).toBeGreaterThan(0);
  const source = await parent.getAttribute("data-thread-id");
  await page.locator("[data-quote-chip]").getByRole("button", { name: "Ask in side chat" }).click();

  const side = page.getByRole("textbox", { name: "Message the side chat" });
  await expect(side).toBeVisible();
  await expect.poll(() => draftOf(side)).toBe(`> It\n\n[Source thread](rustcode://thread/${source})\n\n`);
  await page.getByRole("tab", { name: "Side chat" }).press("Escape");

  await expect(side).toBeHidden();
  await expect(composer).toHaveText("Keep this draft");
  await expect(attachment).toBeVisible();
  await expect.poll(() => parent.evaluate((el) => el.scrollTop)).toBe(original);
});

test("filters turns with their time, outcome and rewind, and restores position on Escape", async ({
  page,
}) => {
  const log = page.getByRole("log", { name: title });
  const rail = page.getByRole("navigation", { name: "Thread timeline" });
  const outline = rail.getByRole("region", { name: "Thread outline" });
  await log.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await rail.getByRole("button", { name: /^Jump to message:/ }).focus();
  const original = await log.evaluate((el) => el.scrollTop);
  expect(original).toBeGreaterThan(0);
  const search = outline.getByRole("textbox", { name: "Filter turns" });
  await search.fill("SEARCH");

  const first = outline.getByRole("button", { name: /Add a search field to the settings panel/ });
  const last = outline.getByRole("button", { name: /Also search what each setting does/ });
  await expect(first).toContainText("Completed");
  await expect(last).toContainText("Completed");
  expect(await first.locator("time").getAttribute("datetime")).not.toBe(
    await last.locator("time").getAttribute("datetime"),
  );
  await expect(outline.getByRole("button", { name: "Rewind to before turn 1" })).toBeVisible();
  await expect(outline.getByText("Match the section names too", { exact: false })).toHaveCount(0);
  await search.fill("filters the sections as you type");
  await expect(last).toHaveCount(0);
  await first.click();
  await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBeLessThan(original);
  await first.press("Escape");
  await expect(outline).toBeHidden();
  await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBe(original);
});
