import type { Page } from "@playwright/test";
import { draftOf, expect, send, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("aside").getByText("Bump the bun lockfile")).toBeVisible();
});

async function sendAndApprove(page: Page, prompt: string) {
  await send(page, prompt);
  const main = page.locator("main");
  await expect(main.getByRole("region", { name: "Approval needed" })).toContainText("edit src/app.ts");
  await main.getByRole("button", { name: /^Allow once(?:\s+⏎)?$/ }).click();
}

test("searches Settings, toggles Light and Dark mode, and closes with Escape", async ({ page }) => {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav).toBeVisible();

  const search = page.getByRole("textbox", { name: "Search settings" });
  await search.fill("Light or dark");
  await page.getByRole("option", { name: /Light or dark/ }).click();
  await expect(page.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();

  await page.getByRole("radio", { name: "Light", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  await page.reload();
  await expect(page.locator("aside").getByText("Bump the bun lockfile")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: "Appearance" })
    .click();
  await page.getByRole("radio", { name: "Dark", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.getByRole("textbox", { name: "Search settings" }).focus();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
});

test("renders a lazy-loaded Smart UI table view in a sandboxed frame and switches tabs", async ({ page }) => {
  await sendAndApprove(page, "show table");

  const group = page.getByRole("group", { name: "Open gaps" });
  const frame = group.locator("iframe");
  await expect(frame).toBeVisible();
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms");

  const view = group.frameLocator("iframe");
  await expect(view.getByText("Files in question answers")).toBeVisible();
  await expect(async () => {
    await view.getByRole("tab", { name: "Closed" }).click();
    await expect(view.getByText("Nothing closed yet")).toBeVisible({ timeout: 1_000 });
  }).toPass();
});

test.describe("Chart.js asset recovery", () => {
  test.use({ serviceWorkers: "block" });

  test("a failed chart keeps the answer readable and retries the library load", async ({ page }) => {
    await page.route(/\/chart\.umd\.min[^/]*\.js(?:\?.*)?$/, (route) => route.abort(), { times: 1 });
    await sendAndApprove(page, "show trend");

    const chart = page.getByRole("group", { name: "Failures this week" });
    const retry = chart.getByRole("button", { name: "Retry" });
    const details = chart.getByText("Technical details", { exact: true });
    const source = chart.locator("pre");
    await expect(retry).toBeVisible();
    await expect(
      page.getByText("Failures fell to zero after Thursday's fixture fix.", { exact: true }),
    ).toBeVisible();
    await expect(details).toBeVisible();
    await expect(source).toBeHidden();
    await details.click();
    await expect(source).toBeVisible();
    await details.click();
    await retry.click();
    const canvas = chart.frameLocator("iframe").getByRole("img", { name: "Runs and failures per day" });
    await expect(canvas).toBeVisible();
    await expect
      .poll(() =>
        canvas.evaluate((el) => {
          const view = el.ownerDocument.defaultView as
            | (Window & { Chart?: { getChart: (canvas: Element) => unknown } })
            | null;
          return Boolean(view?.Chart?.getChart(el));
        }),
      )
      .toBe(true);
  });
});

test("opening a report disclosure keeps its heading in place until Latest is pressed", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await sendAndApprove(page, "show kit");
  const group = page.getByRole("group", { name: "Release 1.11 readiness" });
  const owners = group.frameLocator("iframe").locator("summary").filter({ hasText: "Owners" });
  const latest = page.getByRole("button", { name: "Latest", exact: true });
  await expect(group.getByRole("button", { name: "Enlarge" })).toBeVisible();
  const log = page.getByRole("log", { name: "show kit" });
  await expect(log).toHaveAttribute("aria-busy", "false");
  await expect(log.getByLabel("Answer sent")).toHaveCount(0);
  await owners.evaluate(async (el) => {
    await el.ownerDocument.fonts.ready;
  });
  await expect
    .poll(() =>
      owners.evaluate((el) => {
        const doc = el.ownerDocument;
        return Math.abs(doc.documentElement.clientHeight - doc.body.getBoundingClientRect().height);
      }),
    )
    .toBeLessThan(2);
  await owners.hover();
  await expect(owners).toBeInViewport();
  await expect(latest).toBeHidden();
  const top = (await owners.boundingBox())!.y;
  await owners.click();
  await expect(latest).toBeVisible();
  expect(Math.abs((await owners.boundingBox())!.y - top)).toBeLessThan(2);
  await latest.click();
  await expect(latest).toBeHidden();
  await expect.poll(async () => (await owners.boundingBox())!.y).toBeLessThan(top - 20);
});

test("a stopped report must be run again before it can be enlarged", async ({ page }) => {
  await sendAndApprove(page, "show table");
  const group = page.getByRole("group", { name: "Open gaps" });
  const enlarge = group.getByRole("button", { name: "Enlarge" });
  await expect(enlarge).toBeVisible();
  await group.getByRole("button", { name: "More view actions" }).click();
  await page.getByRole("menuitem", { name: "Stop" }).click();
  await expect(group.locator("iframe")).toHaveCount(0);
  await expect(enlarge).toHaveCount(0);
  await group.getByRole("button", { name: "Run interactive view" }).click();
  await enlarge.click();
  const dialog = page.getByRole("dialog", { name: "Open gaps" });
  const zoom = dialog.getByRole("button", { name: "Zoom in" });
  const actions = dialog.getByRole("button", { name: "More view actions" });
  await zoom.click();
  await expect(actions).toBeVisible();
  expect((await actions.boundingBox())!.y).toBeCloseTo((await zoom.boundingBox())!.y, 0);
  await actions.click();
  const stop = page.getByRole("menuitem", { name: "Stop" });
  await expect(stop).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(stop).toBeHidden();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(group.locator("iframe")).toBeVisible();
});

test("adds Smart UI form answers to the existing draft for editing", async ({ page }) => {
  await sendAndApprove(page, "catalog form");
  const log = page.getByRole("log", { name: "catalog form" });
  await expect(log.getByRole("button", { name: /^Worked for / })).toBeVisible();

  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  const view = log.frameLocator("iframe");
  await composer.fill("Please keep this note.");
  const europe = view.getByRole("checkbox", { name: "Europe", exact: true });
  const other = view.getByRole("textbox", { name: "Regions — Other" });
  await expect(async () => {
    if (!(await europe.isChecked())) await europe.press("Space");
    await expect(europe).toBeChecked({ timeout: 1_000 });
    await other.fill("Africa");
    await expect(other).toHaveValue("Africa", { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  const draft =
    /^Please keep this note\.\n\nGo with these answers\n\n[\s\S]*who: delegate waves[\s\S]*region: Europe\nregion: North America\nregion: Africa\n/;
  await expect(async () => {
    if ((await draftOf(composer)) === "Please keep this note.") {
      await log.evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await view.getByRole("button", { name: "Add to draft" }).click();
    }
    await expect.poll(() => draftOf(composer), { timeout: 1_000 }).toMatch(draft);
  }).toPass({ timeout: 10_000 });
  await expect(composer).toBeFocused();
});

test("shows an image outside the thread folders only after a click", async ({ page }) => {
  await page.getByRole("button", { name: /^Review agent screenshots/ }).click();
  const image = page.getByRole("img", { name: "Blocked screenshot", exact: true });
  const show = page.getByRole("button", { name: "Show image", exact: true });
  await expect(show).toBeVisible();
  await expect(image).toHaveCount(0);
  await show.click();
  await expect(image).toBeVisible();
});

test("renders lazy-loaded VizView charts and checklists", async ({ page }) => {
  await sendAndApprove(page, "show charts");

  const main = page.locator("main");
  await expect(main.getByText("Test time by crate").first()).toBeVisible();
  await expect(main.getByText("Orchestrator v2")).toBeVisible();
  await expect(main.getByText("Worktrees")).toBeVisible();
  await expect(main.getByText("Fan-out compare")).toBeVisible();
});

test("renders Markdown code blocks and GFM tables in replies", async ({ page }) => {
  await sendAndApprove(page, "Update the greeting");

  const main = page.locator("main");
  await expect(main.getByText("Done. I updated the greeting in src/app.ts")).toBeVisible();
  await expect(main.locator("pre").filter({ hasText: 'const greeting = "hello, world";' })).toBeVisible();
  await expect(main.locator("table").getByText("24 pass")).toBeVisible();
});

test("dismisses the command palette with Escape without changing the open thread", async ({ page }) => {
  await page.locator("aside").getByText("Bump the bun lockfile").click();
  const main = page.locator("main");
  const log = main.getByRole("log", { name: "Bump the bun lockfile" });
  await expect(log.getByText(/ · 9s$/)).toBeVisible();

  await page.keyboard.press("Meta+k");
  const palette = page.getByRole("dialog");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(log.getByText(/ · 9s$/)).toBeVisible();
});
