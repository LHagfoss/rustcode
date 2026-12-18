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
  await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
  await expect(async () => {
    if ((await draftOf(composer)) === text) await composer.press("Enter");
    await expect.poll(() => draftOf(composer), { timeout: 1_000 }).not.toBe(text);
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

export async function openView(page: Page, command: string) {
  await expect(page.getByRole("complementary", { name: "Threads" })).toBeVisible();
  await page.keyboard.press("Meta+k");
  const search = page.getByLabel("Search threads and actions");
  await search.fill(command);
  await page.getByRole("dialog").getByText(command, { exact: true }).click();
}

const SETTINGS_GROUPS = {
  Agents: ["Harnesses", "Delegation", "MCP Servers", "Skills", "Connections", "Voice & computer use"],
  "Devices & access": ["Machines", "Remote access", "Outside agents"],
  System: ["Usage", "Statistics", "Diagnostics", "About"],
};

export const SETTINGS_SECTIONS = [
  "General",
  "Chat",
  "Permissions",
  "Appearance",
  "Keyboard",
  ...Object.values(SETTINGS_GROUPS).flat(),
];

export async function openSettingsSection(page: Page, name: string) {
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  if (!(await nav.isVisible())) await page.getByRole("button", { name: "Settings", exact: true }).click();
  const group = Object.entries(SETTINGS_GROUPS).find(([, pages]) => pages.includes(name));
  if (group) {
    const toggle = nav.getByRole("button", { name: group[0], exact: true });
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  }
  await nav.getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("main", { name }).getByRole("heading", { name, level: 1 })).toBeVisible();
}
