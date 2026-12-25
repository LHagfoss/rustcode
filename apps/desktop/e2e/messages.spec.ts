import type { Locator, Page } from "@playwright/test";
import { draftOf, expect, test } from "./fixtures";

const LAST = "Also search what each setting does, not only its name";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("complementary", { name: "Threads" })
    .getByRole("button", { name: /^Give the settings panel a search field/ })
    .click();
  await expect(transcript(page).getByText(LAST)).toBeVisible();
});

function transcript(page: Page) {
  return page.getByRole("log", { name: "Give the settings panel a search field" });
}

/** A message's actions show while it is hovered, so hover it until the button takes the click. */
async function pressOn(message: Locator, button: Locator) {
  await expect(async () => {
    await message.hover();
    await expect(button).toBeVisible({ timeout: 1_000 });
  }).toPass();
  await button.click();
}

for (const action of ["Send from a draft", "Enter while editing", "Send while editing"] as const) {
  test(`/status keeps the file and last turn intact on ${action}`, async ({ page }) => {
    const log = transcript(page);
    const main = page.getByRole("main");
    const box = main.getByRole("textbox", { name: "Message", exact: true }).first();
    const editing = action !== "Send from a draft";
    if (editing) {
      await pressOn(log.getByText(LAST), log.getByRole("button", { name: "Edit message" }).last());
      await expect.poll(() => draftOf(box)).toBe(LAST);
    }

    const attachment = main.getByRole("button", { name: "Remove private.txt" });
    await main.locator('input[type="file"]').setInputFiles({
      name: "private.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Unsent notes"),
    });
    await expect(attachment).toBeVisible();
    await box.fill("/status");
    const option = page.getByRole("option", { name: /status/i }).first();
    await expect(option).toBeVisible();
    if (action === "Enter while editing") await box.press("Enter");
    else await main.getByRole("button", { name: "Send", exact: true }).click();

    await expect(option).toBeHidden();
    const body = main.getByRole("region", { name: "Status", exact: true }).locator("header + div");
    await expect
      .poll(() =>
        body.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }),
      )
      .toBe(true);
    await expect(attachment).toBeVisible();
    await expect(log.getByText(LAST)).toBeVisible();
    await expect(log.getByText("Each setting carries a few keywords now")).toBeVisible();
  });
}

test("edits a sent message and sends it again", async ({ page }) => {
  const log = transcript(page);
  await pressOn(log.getByText(LAST), log.getByRole("button", { name: "Edit message" }).last());

  const box = page.getByRole("main").getByRole("textbox", { name: "Message" }).first();
  await expect.poll(() => draftOf(box)).toBe(LAST);
  await box.fill("Search what each setting does as well");
  await page.getByRole("main").getByRole("button", { name: "Send", exact: true }).first().click();

  await expect(log.getByText("Search what each setting does as well")).toBeVisible();
  await expect(log.getByRole("status").filter({ hasText: "Waiting for approval" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Pending requests" }).getByLabel("Approval needed"),
  ).toBeVisible();
});

test("cancels editing a message and keeps it as it was", async ({ page }) => {
  const log = transcript(page);
  await pressOn(log.getByText(LAST), log.getByRole("button", { name: "Edit message" }).last());
  await page.getByRole("main").getByRole("button", { name: "Cancel" }).click();

  await expect(page.getByRole("main").getByRole("button", { name: "Cancel" })).toHaveCount(0);
  await expect(log.getByText(LAST)).toBeVisible();
});

test("keeps a draft and its attachment separate from a sent message edit", async ({ page }) => {
  const log = transcript(page);
  const main = page.getByRole("main");
  const box = main.getByRole("textbox", { name: "Message", exact: true }).first();
  const attachment = main.getByRole("button", { name: "Remove tomorrow.txt" });
  const draft = "Save the new notes for tomorrow.";
  await box.fill(draft);
  await main.locator('input[type="file"]').setInputFiles({
    name: "tomorrow.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Draft notes"),
  });
  await expect(attachment).toBeVisible();

  const earlier = "Match the section names too, and keep the list open";
  await pressOn(log.getByText(earlier), log.getByRole("button", { name: "Edit message" }).nth(-2));
  await expect.poll(() => draftOf(box)).toBe(earlier);
  await expect(attachment).toHaveCount(0);

  const edit = "Include search by keyboard shortcut.";
  await box.fill(edit);
  await main.getByRole("button", { name: "Send", exact: true }).click();
  const confirmation = page.getByText("Send the edited message?", { exact: true });
  await expect(confirmation).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirmation).toBeHidden();
  await expect.poll(() => draftOf(box)).toBe(edit);
  await expect(attachment).toHaveCount(0);

  await main.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.poll(() => draftOf(box)).toBe(draft);
  await expect(attachment).toBeVisible();
});

test("retries a message and the turn runs again", async ({ page }) => {
  const log = transcript(page);
  await pressOn(log.getByText(LAST), log.getByRole("button", { name: "Retry message" }).last());

  await expect(log.getByRole("status").filter({ hasText: "Waiting for approval" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Pending requests" }).getByLabel("Approval needed"),
  ).toBeVisible();
  await expect(log.getByRole("button", { name: "Retry message" }).last()).toBeDisabled();
});

test("forks the chat into a thread of its own", async ({ page }) => {
  const log = transcript(page);
  await pressOn(
    log.getByText(/^Added a field above the panel/),
    log.getByRole("button", { name: "Fork chat" }).first(),
  );

  await expect(
    page
      .getByRole("complementary", { name: "Threads" })
      .getByRole("button", { name: /^Give the settings panel a search field \(fork\)/ }),
  ).toBeVisible();
});

test("asks about a reply in a side chat beside the thread", async ({ page }) => {
  const log = transcript(page);
  await pressOn(
    log.getByText(/^Added a field above the panel/),
    log.getByRole("button", { name: "Ask in a side chat" }).first(),
  );

  await expect(page.getByRole("tab", { name: "Side chat" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("textbox", { name: "Message the side chat" })).toBeVisible();
});
