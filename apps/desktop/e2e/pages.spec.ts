import type { Page } from "@playwright/test";
import { expect, openThread, openView, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

async function openSettingsSection(page: Page, section: string) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("button", { name: section, exact: true })
    .click();
}

test("shows Statistics with activity, totals and cost by harness", async ({ page }) => {
  await openSettingsSection(page, "Statistics");
  const settings = page.getByRole("region", { name: "Settings" });
  await expect(settings.getByRole("heading", { name: "Statistics", level: 1 })).toBeVisible();
  await expect(settings.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
  await expect(settings.getByRole("heading", { name: "Daily activity" })).toBeVisible();
  await expect(settings.getByRole("img", { name: /^Claude Code \$/ })).toBeVisible();
  await expect(settings.getByRole("table").first()).toBeVisible();
  await settings.getByRole("tab", { name: "Activity" }).click();
  await expect(settings.getByRole("heading", { name: "Lifetime activity" })).toBeVisible();
  await expect(settings.getByRole("combobox", { name: "Period" })).toHaveCount(0);
  await settings.getByRole("tab", { name: "Threads" }).click();
  const table = settings.getByRole("table");
  await table.getByRole("button", { name: "Cost" }).click();
  await expect(table.locator("th").last()).toHaveAttribute("aria-sort", "descending");
  await table.getByRole("button", { name: "Cost" }).click();
  await expect(table.locator("th").last()).toHaveAttribute("aria-sort", "ascending");
  await settings.getByPlaceholder("Search threads").fill("LOGIN");
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await expect(table.locator("tbody")).toContainText("Add the login form");
});

test("keeps comparison rows matched to the selected period when reads finish out of order", async ({
  page,
}) => {
  await page.goto("/?transport=perf&threads=1&messages=1");
  await openSettingsSection(page, "Statistics");
  await page.evaluate(() => {
    const app = window as unknown as {
      __rustcode: { engine: () => { write: (line: string) => void; receive: (line: string) => void } };
      comparisonReads: number[];
    };
    const connection = app.__rustcode.engine();
    const write = connection.write;
    app.comparisonReads = [];
    connection.write = (line) => {
      const request = JSON.parse(line);
      if (request.method === "_rustcode/data/usage" && request.params?.groupBy === "model_effort") {
        app.comparisonReads.push(request.id);
      } else {
        write(line);
      }
    };
  });
  const settings = page.getByRole("region", { name: "Settings" });
  await settings.getByRole("tab", { name: "Compare" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { comparisonReads: number[] }).comparisonReads.length),
    )
    .toBe(1);
  await settings.getByRole("combobox", { name: "Period" }).click();
  await page.getByRole("option", { name: "7 days" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { comparisonReads: number[] }).comparisonReads.length),
    )
    .toBe(2);

  const answer = async (index: number, model: string) => {
    await page.evaluate(
      ({ index, model }) => {
        const app = window as unknown as {
          __rustcode: { engine: () => { receive: (line: string) => void } };
          comparisonReads: number[];
        };
        app.__rustcode.engine().receive(
          JSON.stringify({
            jsonrpc: "2.0",
            id: app.comparisonReads[index],
            result: {
              group_by: "model_effort",
              rows: [{ harness: "codex", model, effort: "high", turns: 1, input_tokens: 42 }],
            },
          }),
        );
      },
      { index, model },
    );
  };
  await answer(1, "new-model");
  await expect(settings.getByRole("rowheader", { name: /new-model/ })).toBeVisible();
  await answer(0, "old-model");
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
  await expect(settings.getByRole("rowheader", { name: /new-model/ })).toBeVisible();
  await expect(settings.getByRole("rowheader", { name: /old-model/ })).toHaveCount(0);
});

test("shows Usage limits on the Usage page", async ({ page }) => {
  await openSettingsSection(page, "Usage");
  const settings = page.getByRole("region", { name: "Settings" });
  await expect(settings.getByRole("heading", { name: "Usage", level: 1 })).toBeVisible();
});

test("lists paired machines with optional live load", async ({ page }) => {
  await openView(page, "Show Machines");
  await expect(page.getByRole("heading", { name: "Machines", level: 1 })).toBeVisible();
  await expect(page.getByText("2 of 2 online")).toBeVisible();
  await expect(page.getByRole("button", { name: "Settings for This Mac" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Settings for Lars's Linux box" })).toBeVisible();
  const cpu = page.getByRole("meter", { name: "CPU" });
  await expect(cpu).toHaveCount(0);
  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "CPU" }).click();
  await page.keyboard.press("Escape");
  await expect(cpu).toHaveCount(2);
});

test("keeps how the machines are listed", async ({ page }) => {
  const machines = page.getByRole("main", { name: "Machines" });
  const open = () => openView(page, "Show Machines");
  await open();
  await expect(machines.getByRole("radio", { name: "List" })).toBeChecked();
  await machines.getByRole("radio", { name: "Grid" }).click();
  await machines.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Last minute" }).click();
  await page.getByRole("menuitemcheckbox", { name: "CPU" }).click();
  await page.reload();
  await open();
  await expect(machines.getByRole("radio", { name: "Grid" })).toBeChecked();
  await expect(machines.getByRole("img", { name: "CPU use over the last minute" })).toHaveCount(2);
  await expect(machines.getByRole("img", { name: "Memory use over the last minute" })).toHaveCount(0);
});

test("finds a setting with the settings search", async ({ page }) => {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const search = page.getByRole("textbox", { name: "Search settings" });
  await search.fill("theme");
  const results = page.getByRole("listbox", { name: "Settings results" });
  await expect(results.getByRole("option", { name: "Theme Appearance" })).toBeVisible();

  await expect(page.getByRole("heading", { name: "Theme", exact: true })).toBeVisible();
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await search.fill("theme");
  await results.getByRole("option", { name: "Theme Appearance" }).click();
  const settings = page.getByRole("region", { name: "Settings" });
  await expect(settings.getByRole("heading", { name: "Appearance", level: 1 })).toBeVisible();
  await expect(settings.getByRole("radiogroup", { name: "Theme" })).toBeVisible();
});

/** The mock runs as a Mac whatever the host is (lib/platform.ts), so Mod is Meta. */
test.describe("keyboard shortcuts", () => {
  test("Mod+K opens the command palette and Escape closes it", async ({ page }) => {
    await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
    await page.keyboard.press("Meta+k");
    const palette = page.getByRole("dialog");
    await expect(palette.getByLabel("Search threads and actions")).toBeFocused();
    await page.keyboard.type("D");
    await expect(palette.getByRole("option").first()).toContainText("Thread details");
    await expect(palette.getByRole("option").first()).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);
  });

  test("Mod+, dismisses the image viewer and opens Settings", async ({ page }) => {
    await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
    await page.locator('input[type="file"]').setInputFiles("public/icon-512.png");
    await page.getByRole("button", { name: "Open icon-512.png" }).click();
    const viewer = page.getByRole("dialog", { name: "icon-512.png" });
    await expect(viewer).toBeVisible();
    await page.keyboard.press("Meta+,");
    await expect(page.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
    await expect(viewer).toHaveCount(0);
  });

  test("Mod+B hides and shows the sidebar", async ({ page }) => {
    const aside = page.getByRole("complementary", { name: "Threads" });
    await expect(aside).toBeVisible();
    await page.keyboard.press("Meta+b");
    await expect(aside).toBeHidden();
    await page.keyboard.press("Meta+b");
    await expect(aside).toBeVisible();
  });

  test("Mod+N starts a new thread from an open one", async ({ page }) => {
    await page.getByRole("complementary", { name: "Threads" }).getByText("Bump the bun lockfile").click();
    await expect(page.getByRole("heading", { name: /\(change folder\)/ })).toHaveCount(0);
    await page.keyboard.press("Meta+n");
    await expect(page.getByRole("heading", { name: /\(change folder\)/ })).toBeVisible();
  });
});

test("previews colors, inspects the composer and saves a separate theme", async ({ page }) => {
  await openSettingsSection(page, "Appearance");
  const open = page.getByRole("button", { name: "Edit colors" });
  const editor = page.getByRole("dialog", { name: "Theme editor" });
  const color = editor.getByRole("textbox", { name: "Hex color" });
  const token = () =>
    page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--rc-bg").trim());
  const original = await token();
  await open.click();
  await color.fill("#172132");
  await expect.poll(token).toBe("#172132");
  await editor.getByRole("button", { name: "Undo" }).click();
  await expect.poll(token).toBe(original);
  await color.fill("#132139");
  await editor.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(token).toBe(original);
  await open.click();
  await editor.getByRole("button", { name: "Inspect" }).click();
  await page.getByRole("textbox", { name: "Message" }).click({ position: { x: 12, y: 12 } });
  await expect(editor.getByRole("searchbox")).toHaveValue("composer hue");
  await color.fill("#283747");
  await editor.getByRole("textbox", { name: "New theme name" }).fill("after-hours");
  await editor.getByRole("button", { name: "Save copy" }).click();
  await expect(page.getByRole("radio", { name: /after-hours/ })).toHaveAttribute("aria-checked", "true");
  await expect
    .poll(() =>
      page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--rc-composer-hue").trim(),
      ),
    )
    .toBe("#283747");
});

test("keeps an unsaved line comment across review layouts", async ({ page }) => {
  await openThread(page, "Fix the composer focus ring");
  await openView(page, "Review changes of this thread");
  const gutter = (line: number) => page.getByRole("button", { name: `Comment on line ${line}`, exact: true });
  await gutter(1).first().click();
  const comment = page.getByRole("textbox", { name: "Comment", exact: true });
  await comment.fill("Deleted line");
  await gutter(2).first().click();
  await expect(comment).toHaveValue("");
  await comment.fill("Keep this draft");
  for (const name of ["Split", "Unified"]) {
    await page.getByRole("radio", { name, exact: true }).click();
    await expect(comment).toHaveValue("Keep this draft");
  }
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.getByRole("radio", { name: "Split", exact: true }).click();
  await expect(page.getByText("Keep this draft", { exact: true })).toHaveCount(1);
  await gutter(2).first().click();
  await comment.fill("Left side");
  await gutter(2).last().click();
  await expect(comment).toHaveValue("");
});
