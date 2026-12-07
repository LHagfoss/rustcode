import { test as base, expect, type Page } from "@playwright/test";

export const test = base.extend<{ pageErrors: Error[] }>({
  pageErrors: [
    async ({ page }, use, testInfo) => {
      const errors: Error[] = [];
      const console: string[] = [];
      page.on("pageerror", (error) => errors.push(error));
      page.on("console", (message) => console.push(`[${message.type()}] ${message.text()}`));
      await use(errors);
      if (testInfo.status !== testInfo.expectedStatus && console.length) {
        await testInfo.attach("console", { body: console.join("\n"), contentType: "text/plain" });
      }
      expect(errors.map((error) => error.message)).toEqual([]);
    },
    { auto: true },
  ],
});

/**
 * Sends `text` from the composer the way a person does, with Enter, once the app can send: Send is
 * enabled only when the engine is ready. Enter is pressed again while the draft is still in the
 * field, because WebKit sometimes drops the first one right after `fill`; a message that left
 * clears the field.
 */
export async function send(page: Page, text: string) {
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(text);
  await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
  await expect(async () => {
    if ((await composer.inputValue()) === text) await composer.press("Enter");
    await expect(composer).not.toHaveValue(text, { timeout: 1_000 });
  }).toPass();
}

/**
 * Opens a sidebar thread, then rests the pointer on the empty top of the chat: left on the list,
 * it hovers whichever row slid under it and that row's hover card covers the transcript.
 */
export async function openThread(page: Page, title: string) {
  await page.getByRole("complementary", { name: "Threads" }).getByText(title).click();
  const header = await page.locator("main").boundingBox();
  if (header) await page.mouse.move(header.x + header.width / 2, header.y + 8);
}

export { expect };
