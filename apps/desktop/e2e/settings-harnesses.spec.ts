import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.keyboard.press("Meta+,");
  await page.getByRole("textbox", { name: "Search settings" }).fill("harness");
  await page.getByRole("option", { name: "Harnesses Harnesses" }).click();
  await expect(harnesses(page).getByRole("heading", { name: "Harnesses", level: 1 })).toBeVisible();
});

function harnesses(page: Page) {
  return page.getByRole("main", { name: "Harnesses" });
}

test("lists each harness with its install state", async ({ page }) => {
  await expect(harnesses(page).getByRole("button", { name: "Show Codex settings" })).toContainText("Ready");
  await expect(harnesses(page).getByRole("switch", { name: "Use Codex" })).toBeChecked();
  await expect(harnesses(page).getByRole("switch", { name: "Use Gemini CLI" })).toBeDisabled();
  await expect(harnesses(page).getByText("brew install gemini-cli")).toBeVisible();
});

test("filters the harness list by name", async ({ page }) => {
  await harnesses(page).getByRole("textbox", { name: "Filter harnesses" }).fill("codex");

  await expect(harnesses(page).getByRole("button", { name: "Show Codex settings" })).toBeVisible();
  await expect(harnesses(page).getByRole("button", { name: "Show Claude Code settings" })).toHaveCount(0);
});

test("searches the agent catalog and picks an agent", async ({ page }) => {
  const agents = harnesses(page).getByRole("list", { name: "Agents" });
  await expect(async () => {
    if (!(await agents.isVisible())) {
      await page
        .getByRole("button", { name: "Add harness" })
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
