import { draftOf, expect, test } from "./fixtures";

const title = "Give the settings panel a search field";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1512, height: 700 });
  await page.goto("/");
  await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
  const log = page.getByRole("log", { name: title });
  await expect(log.getByText(/Each setting carries/)).toBeVisible();
  await expect.poll(() => log.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(60);
  await log.hover();
  await page.mouse.wheel(0, -700);
  await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBe(0);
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

  const original = 60;
  await parent.evaluate((el, top) => {
    el.scrollTop = top;
  }, original);
  await expect.poll(() => parent.evaluate((el) => el.scrollTop)).toBe(original);
  const passage = await parent.getByText(/^It now matches section headings/).boundingBox();
  if (!passage) throw new Error("The reply must be visible to select it");
  await page.mouse.dblclick(passage.x + 5, passage.y + 8);
  const selection = await page.evaluate(() => getSelection()?.toString());
  expect(selection).toBe("It");
  await expect.poll(() => parent.evaluate((el) => el.scrollTop)).toBe(original);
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
  await rail.getByRole("button", { name: /^Jump to message:/ }).focus();
  const original = 60;
  await log.evaluate((el, top) => {
    el.scrollTop = top;
  }, original);
  await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBe(original);
  const search = outline.getByRole("textbox", { name: "Filter turns" });
  await search.focus();
  await expect.poll(() => log.evaluate((el) => el.scrollTop)).toBe(original);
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
