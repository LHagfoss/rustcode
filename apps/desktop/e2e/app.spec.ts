import { expect, expectBlockedComposer, send, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("boots to an empty composer and the thread list", async ({ page }) => {
  await expect(page).toHaveTitle("RustCode");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /\(change folder\)/ })).toBeVisible();
  await expect(page.locator("aside").getByText("Bump the bun lockfile")).toBeVisible();
});

test("sends a message, approves the edit and finishes the turn", async ({ page }) => {
  await send(page, "Hello from e2e");

  const main = page.locator("main");
  const dock = main.getByRole("region", { name: "Pending requests" });
  await expect(dock.getByRole("region", { name: "Approval needed" })).toContainText("edit src/app.ts");
  await expect(main.getByRole("log").getByLabel("Approval needed")).toHaveCount(0);
  await expect(
    page.getByRole("complementary", { name: "Threads" }).getByText("Hello from e2e"),
  ).toBeVisible();

  await main.getByRole("button", { name: /^Allow once(?:\s+⏎)?$/ }).click();
  await expect(main.getByRole("log").getByText("Done. I updated the greeting in src/app.ts")).toBeVisible();
  await expect(dock).toHaveCount(0);
  await expect(main.getByRole("region", { name: "Approval needed" })).toHaveCount(0);
});

test("a secret request stays masked and out of chat", async ({ page }) => {
  await send(page, "secret card");
  const dock = page.getByRole("region", { name: "Pending requests" });
  const form = dock.getByRole("form", { name: "Secret API_KEY" });
  const input = form.getByLabel("API_KEY", { exact: true });
  await expect(input).toHaveAttribute("type", "password");
  await expectBlockedComposer(page);
  await expect(form.getByText(/Saves to .env.local/)).toBeVisible();
  const details = form.getByRole("button", { name: "Request details" });
  const reason = form.getByText("Authenticate the deployment");
  await expect(reason).toBeHidden();
  await details.click();
  await expect(reason).toBeVisible();
  await details.click();
  await expect(reason).toBeHidden();
  const save = form.getByRole("button", { name: "Save" });
  await expect(save).toBeDisabled();
  await input.fill("example-only");
  await expect(save).toBeEnabled();
  await form.getByRole("button", { name: "Show" }).click();
  await expect(input).toHaveAttribute("type", "text");
  await form.getByRole("button", { name: "Hide" }).click();
  await expect(input).toHaveAttribute("type", "password");
  const log = page.getByRole("log");
  await expect(log.getByRole("form")).toHaveCount(0);
  await form.getByRole("button", { name: "Decline" }).click();
  await expect(form).toHaveCount(0);
  await expect(log.getByText("Authenticate the deployment")).toHaveCount(0);
  await expect(log).not.toContainText("example-only");
});

test("opens a thread from the sidebar", async ({ page }) => {
  await page.locator("aside").getByText("Bump the bun lockfile").click();
  const main = page.locator("main");
  const log = main.getByRole("log", { name: "Bump the bun lockfile" });
  await expect(log.getByText(/ · 9s$/)).toBeVisible();
  await expect(log.getByText(/^Worked/)).toHaveCount(0);
  await expect(main.getByRole("heading", { name: /\(change folder\)/ })).toHaveCount(0);
});

test("quotes reply text after opening a thread from sidebar search", async ({ page }) => {
  const sidebar = page.getByRole("complementary", { name: "Threads" });
  const button = sidebar.getByRole("button", { name: "Search threads", exact: true });
  await expect(sidebar.getByRole("textbox", { name: "Search threads" })).toHaveCount(0);
  await button.click();
  const palette = page.getByRole("dialog");
  const search = palette.getByLabel("Search threads and actions");
  await expect(search).toBeFocused();
  await search.fill("Bump the bun lockfile");
  await palette.getByText("Bump the bun lockfile", { exact: true }).click();
  await expect(palette).toHaveCount(0);
  const reply = page.locator("[data-quote-source] p");
  const quote = page.getByRole("button", { name: "Quote in the composer" });
  await reply.dblclick({ position: { x: 12, y: 10 } });
  await expect(quote).toBeVisible();
  await page.keyboard.press("Meta+Shift+l");
  await expect(page.getByRole("textbox", { name: "Message" })).toContainText("Done");
  await reply.dblclick({ position: { x: 12, y: 10 } });
  await expect(quote).toBeVisible();
  await page.getByRole("textbox", { name: "Message" }).dispatchEvent("selectionchange", { bubbles: true });
  await expect(quote).toBeHidden();
});

test("finds a thread with the command palette", async ({ page }) => {
  await page.keyboard.press("Meta+k");
  const search = page.getByLabel("Search threads and actions");
  await page.keyboard.type("pricign");
  await expect(search).toHaveValue("pricign");
  const palette = page.getByRole("dialog");
  await expect(palette.getByText("Tidy the pricing page copy")).toBeVisible();
  await expect(palette.getByText("Bump the bun lockfile")).toHaveCount(0);

  await search.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(page.locator("main").getByText("Tidy the pricing page copy").first()).toBeVisible();
});

test("opens Settings", async ({ page }) => {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Notifications", exact: true })).toBeVisible();
});

test("the command palette keeps Tab inside and closes on a click outside", async ({ page }) => {
  await page.keyboard.press("Meta+k");
  const palette = page.getByRole("dialog");
  const search = palette.getByLabel("Search threads and actions");
  await expect(search).toBeFocused();
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Shift+Tab");
    expect(await palette.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  await page.mouse.click(20, 900);
  await expect(palette).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveCSS("pointer-events", "none");
});

test("the palette opens with common actions and no recent threads", async ({ page }) => {
  await page.keyboard.press("Meta+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette.getByRole("option").first()).toContainText("New thread");
  await expect(palette.getByRole("combobox")).toHaveAttribute("aria-activedescendant", /.+/);
  await expect(palette.getByText("Recent threads", { exact: true })).toHaveCount(0);
  const input = palette.getByRole("combobox");
  const actions = palette.getByRole("group", { name: "Actions", exact: true }).getByRole("option");
  await expect(actions.nth(1)).toContainText("Add project folder");
  await expect(actions.first()).toHaveAttribute("aria-selected", "true");
  await input.press("ArrowDown");
  await expect(actions.nth(1)).toHaveAttribute("aria-selected", "true");
  await input.press("ArrowUp");
  await expect(actions.first()).toHaveAttribute("aria-selected", "true");
  await palette.getByText("Switch theme", { exact: true }).click();
  const themes = palette.getByLabel("Filter themes");
  await expect(themes).toBeVisible();
  await themes.press("Backspace");
  const search = palette.getByLabel("Search threads and actions");
  await expect(search).toBeVisible();
  await search.fill("rustcode");
  const folders = palette.getByRole("group", { name: "Start a new thread" });
  await expect(palette.getByRole("option").first()).toHaveAccessibleName(/New thread in rustcode.*Model/i);
  await expect(folders.getByRole("option").first()).toHaveAttribute("aria-selected", "true");
  await expect(palette.getByRole("group", { name: "Existing threads" })).toBeVisible();
  await search.fill("login");
  await expect(palette.getByRole("option").filter({ hasText: "Add the login form" }).first()).toBeVisible();
  await expect(palette.getByRole("option").filter({ hasText: "Settings ›" })).toHaveCount(2);
  await search.fill("dark mode toggle");
  await expect(palette.getByRole("option").filter({ hasText: "Add a dark mode toggle" })).toContainText(
    "Settled",
  );
});

test("Settings takes focus from a narrow thread sheet", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 820 });
  await page.locator('[data-row-id="mock-thread-4"]').click();
  await page.getByRole("button", { name: "Thread info", exact: true }).click();
  await expect(page.locator("#root")).toHaveJSProperty("inert", true);
  await page.keyboard.press("Meta+,");
  await expect(page.getByLabel("Settings sections")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("#root")).toHaveJSProperty("inert", false);
});

for (const via of ["keyboard", "mouse"]) {
  test(`a worktree move keeps focus after its ${via} menu closes`, async ({ page }) => {
    const row = page.locator('[data-row-id="mock-thread-4"]');
    if (via === "keyboard") await row.press("Shift+F10");
    else await row.click({ button: "right" });
    await page.getByText("Move to project", { exact: true }).hover();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("menu").nth(1).getByRole("menuitem").first().click();
    const move = page.getByRole("button", { name: "Move thread", exact: true });
    await expect(move).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(move).toBeHidden();
  });
}

test.describe("compact activity", () => {
  test.use({
    storageState: async ({ baseURL }, use) => {
      if (!baseURL) throw new Error("Activity preferences need the app origin");
      await use({
        cookies: [],
        origins: [
          {
            origin: new URL(baseURL).origin,
            localStorage: [{ name: "rustcode.activityDetail", value: "compact" }],
          },
        ],
      });
    },
  });

  test("compact activity stays expanded after the approved turn finishes", async ({ page }) => {
    await send(page, "Run the checks and edit the greeting");
    const log = page.getByRole("log");
    const working = log.getByRole("button", { name: /^View activity.*tool call/ });
    await expect(log.getByRole("status").filter({ hasText: "Waiting for approval" })).toBeVisible();
    await working.press("Enter");
    await expect(log.getByRole("list", { name: "Activity history" })).toBeVisible();
    await page
      .getByRole("main")
      .getByRole("button", { name: /^Allow once(?:\s+⏎)?$/ })
      .click();
    await expect(log.getByText("Done. I updated the greeting in src/app.ts")).toBeVisible();
    const worked = log.getByRole("button", { name: /^Worked/ });
    await expect(worked).toHaveAttribute("aria-expanded", "true");
    await worked.press("Enter");
    await expect(worked).toHaveAttribute("aria-expanded", "false");
  });
});
