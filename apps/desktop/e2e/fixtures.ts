import { test as base, expect, type Locator, type Page } from "@playwright/test";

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

/** What the composer's field holds: the plain textarea's value, or the rich field's Markdown. */
export function draftOf(composer: Locator): Promise<string> {
  return composer.evaluate((el) => (el as HTMLTextAreaElement).value);
}

/**
 * Sends `text` from the composer the way a person does, with Enter, once the app can send: Send is
 * enabled only when the engine is ready. Enter is pressed again while the draft is still in the
 * field, because WebKit sometimes drops the first one right after `fill`; a message that left
 * clears the field.
 */
export async function send(page: Page, text: string) {
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill(text);
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  await expect(async () => {
    if ((await draftOf(composer)) === text) await composer.press("Enter");
    await expect.poll(() => draftOf(composer), { timeout: 1_000 }).not.toBe(text);
  }).toPass();
}

export async function expectBlockedComposer(page: Page) {
  const box = page.locator("[inert] [data-rc-composer]");
  await expect(box).toBeVisible();
  await expect(box.locator("[data-rc-field]")).not.toBeEditable();
}

export async function openApprovalFeedback(page: Page) {
  const dock = page.getByRole("region", { name: "Pending requests" });
  const feedback = dock.getByRole("button", { name: "Deny with feedback" });
  if (await feedback.isVisible()) {
    await feedback.click();
  } else {
    await dock.getByRole("button", { name: "More options" }).click();
    await page.getByRole("menuitem", { name: "Deny with feedback" }).click();
  }
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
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

export async function openView(page: Page, command: string) {
  await expect(page.getByRole("complementary", { name: "Threads" })).toBeVisible();
  await page.keyboard.press("Meta+k");
  const search = page.getByLabel("Search threads and actions");
  await search.fill(command);
  await page.getByRole("dialog").getByText(command, { exact: true }).click();
}
