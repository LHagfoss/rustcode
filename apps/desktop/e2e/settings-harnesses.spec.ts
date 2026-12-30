import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => openHarnesses(page));

async function openHarnesses(page: Page) {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  await page.keyboard.press("Meta+,");
  await page.getByRole("textbox", { name: "Search settings" }).fill("harness");
  await page.getByRole("option", { name: "Harnesses Settings page", exact: true }).click();
  await expect(harnesses(page).getByRole("heading", { name: "Harnesses", level: 1 })).toBeVisible();
}

function harnesses(page: Page) {
  return page.getByRole("main", { name: "Harnesses" });
}

test("lists each harness with its install state", async ({ page }) => {
  await expect(harnesses(page).getByRole("button", { name: "Show Codex settings" })).toContainText("Ready");
  await expect(harnesses(page).getByRole("switch", { name: "Use Codex" })).toBeChecked();
  await expect(harnesses(page).getByRole("switch", { name: "Use Gemini CLI" })).toBeDisabled();
  const install = harnesses(page).getByText("brew install gemini-cli");
  await expect(install).toBeHidden();
  await harnesses(page).getByRole("button", { name: "Show Gemini CLI settings" }).click();
  await expect(install).toBeVisible();
});

test("searches the harness list by name", async ({ page }) => {
  const search = harnesses(page).getByRole("textbox", { name: "Search harnesses" });
  await expect(search).toHaveAttribute("placeholder", "Search");
  await search.fill("codex");

  await expect(harnesses(page).getByRole("button", { name: "Show Codex settings" })).toBeVisible();
  const claude = harnesses(page).getByRole("button", { name: "Show Claude Code settings" });
  await expect(claude).toHaveCount(0);
  await search.clear();
  await expect(claude).toBeVisible();
});

test("opens installation choices and returns to account management", async ({ page }) => {
  const main = harnesses(page);
  await main.getByRole("tab", { name: "Set up" }).click();
  const setup = main.getByRole("tabpanel", { name: "Set up" });
  await expect(setup.getByRole("switch", { name: "Use Codex" })).toBeChecked();
  await setup.getByText(/^Install another agent/).click();
  await expect(setup.locator("details").getByText("Gemini CLI", { exact: true })).toBeVisible();
  await setup.getByRole("button", { name: "Install", exact: true }).first().click();
  await expect(page.getByText("brew install gemini-cli", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(setup.getByRole("button", { name: "Stop waiting" })).toBeVisible();
  await main.getByRole("tab", { name: "Manage" }).click();
  await expect(main.getByRole("button", { name: "Show Codex settings" })).toBeVisible();
});

test("searches the agent catalog and picks an agent", async ({ page }) => {
  const agents = harnesses(page).getByRole("list", { name: "Agents" });
  await expect(async () => {
    if (!(await agents.isVisible())) {
      await page
        .getByRole("tab", { name: "Catalog" })
        .filter({ visible: true })
        .first()
        .click({ timeout: 2_000 });
    }
    await expect(agents).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await expect(agents.getByRole("button", { name: /^GitHub Copilot CLI/ })).toBeVisible();

  await harnesses(page).getByRole("textbox", { name: "Search agents" }).fill("grok");
  await expect(agents.getByRole("button", { name: /^Grok Build/ })).toBeVisible();
  await expect(agents.getByRole("button", { name: /^GitHub Copilot CLI/ })).toHaveCount(0);

  await agents.getByRole("button", { name: /^Grok Build/ }).click();
  await expect(agents).toHaveCount(0);
  await expect(harnesses(page).getByRole("textbox", { name: "Name" })).toHaveValue("Grok Build");
  await expect(harnesses(page).getByRole("textbox", { name: "Executable" })).toHaveValue("grok");
  await expect(harnesses(page).getByRole("textbox", { name: "Argument 1" })).toHaveValue("--no-auto-update");
  await expect(harnesses(page).getByText("grok login")).toBeVisible();
});

test("returns to the verified harness and allows cancelling edits and removal", async ({ page }) => {
  const main = harnesses(page);
  await main.getByRole("tab", { name: "Catalog" }).click();
  await main.getByRole("button", { name: /^Grok Build/ }).click();
  await main.getByRole("button", { name: "Add and verify" }).click();
  await expect(main.getByRole("tab", { name: "Manage" })).toHaveAttribute("aria-selected", "true");
  const edit = main.getByRole("button", { name: /Edit Grok Build/ });
  await expect(edit).toBeHidden();
  await main.getByRole("button", { name: "Show Grok Build settings" }).click();
  await edit.click();
  await main.getByRole("textbox", { name: "Executable" }).fill("changed");
  await main.getByRole("button", { name: "Cancel" }).click();
  await edit.click();
  await expect(main.getByRole("textbox", { name: "Executable" })).toHaveValue("grok");
  await main.getByRole("button", { name: "Remove harness" }).click();
  await expect(page.getByText("Remove “Grok Build”?")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(main.getByRole("switch", { name: "Use Grok Build" })).toBeChecked();
});

test("hides only the card and restores it by keyboard across visits", async ({ page }) => {
  const main = harnesses(page);
  await main.getByRole("button", { name: "Show Codex settings" }).click();
  const hide = main.getByRole("button", { name: "Hide Codex from this list" });
  const hidden = main.getByRole("button", { name: /Hidden harnesses/ });
  await hide.press("Enter");
  await expect(hidden).toBeFocused();
  await openHarnesses(page);
  await expect(main.getByRole("article", { name: "Codex" })).toHaveCount(0);
  await hidden.press("Space");
  await main.getByRole("button", { name: "Show Codex in this list" }).press("Enter");
  await expect(main.getByRole("button", { name: "Show Codex settings" })).toBeFocused();
  await expect(hidden).toHaveCount(0);
  await openHarnesses(page);
  await expect(main.getByRole("switch", { name: "Use Codex" })).toBeChecked();
  await expect(main.getByRole("article", { name: "Codex" })).toContainText("2 logins");
});

test("keeps built-ins and asks before unlinking a login on a narrow window", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 850 });
  const main = harnesses(page);
  for (const name of ["RustCode", "Codex"]) {
    const card = main.getByRole("article", { name });
    await card.getByRole("button", { name: `Show ${name} settings` }).click();
    await expect(card.getByRole("button", { name: "Remove harness" })).toHaveCount(0);
    await expect.poll(() => card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  const remove = main.getByRole("button", { name: /Remove the .+ account/ });
  await remove.first().click();
  await expect(page.getByText(/Your sign-in and conversations stay/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(remove).toHaveCount(2);
});

test("removes a custom configuration only after confirmation", async ({ page }) => {
  const main = harnesses(page);
  const card = main.getByRole("article", { name: "Local Agent" });
  await card.getByRole("button", { name: "Show Local Agent settings" }).click();
  await card.getByRole("button", { name: "Remove harness" }).click();
  await expect(page.getByText("Remove “Local Agent”?")).toBeVisible();
  await page.getByRole("button", { name: "Remove harness", exact: true }).last().click();
  await expect(card).toHaveCount(0);
  await expect(main.getByRole("article", { name: "Codex" })).toBeVisible();
});
