import { expect, test } from "./fixtures";

test("selects the same model on a different account by keyboard and keeps its effort", async ({ page }) => {
  await page.goto("/");
  const model = page.getByRole("button", { name: "Model", exact: true });
  const account = page.getByRole("button", { name: "Account", exact: true });
  const effort = page.getByRole("button", { name: "Effort", exact: true });
  const search = page.getByRole("textbox", { name: "Search models" });

  await model.press("Enter");
  await search.fill("Paral");
  await expect(page.getByRole("option", { name: /GPT 6 Luna.*Codex.*Paral/ })).toBeVisible();
  await search.press("Enter");
  await expect(model).toContainText("GPT 6 Luna");
  await expect(account).toHaveAccessibleDescription("Paral");

  await effort.click();
  const slider = page.getByRole("slider");
  await slider.press("End");
  await expect(slider).toHaveAttribute("aria-valuetext", "High");
  await page.keyboard.press("Escape");

  await model.press("Enter");
  await search.fill("Personal 1");
  await expect(page.getByRole("option", { name: /GPT 6 Luna.*Codex.*Personal 1/ })).toBeVisible();
  await search.press("Enter");
  await expect(model).toContainText("GPT 6 Luna");
  await expect(account).toHaveAccessibleDescription("Personal 1");
  await expect(effort).toContainText("High");
});

test("scrolls through Latest and logins on the buttons with their pickers open or closed", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      "rustcode.model-picker.recents",
      JSON.stringify([
        { harness: "rustcode", model: "chatgpt/gpt-6-luna" },
        { harness: "codex", model: "gpt-6-astra" },
        { harness: "rustcode", model: "claude-sonnet-5" },
      ]),
    ),
  );
  await page.goto("/");
  const model = page.getByRole("button", { name: "Model", exact: true });
  const account = page.getByRole("button", { name: "Account", exact: true });
  await model.hover();
  await page.mouse.wheel(0, -100);
  await expect(model).toContainText("Sonnet 5");
  await model.click();
  await expect(page.getByRole("option", { name: "GPT 6 Astra" })).toHaveCount(2);
  await model.hover();
  await page.mouse.wheel(0, -100);
  await expect(page.getByRole("option", { selected: true })).toContainText("GPT 6 Astra");
  await page.keyboard.press("Escape");
  await expect(account).toHaveAccessibleDescription("Paral");
  await account.hover();
  await page.mouse.wheel(0, 100);
  await expect(account).toHaveAttribute("aria-description", "Personal 1");
  await account.click();
  await page.mouse.wheel(0, -100);
  await expect(page.getByRole("menuitemradio", { name: /Paral/ })).toHaveAttribute("aria-checked", "true");
  await model.click();
  await expect(page.getByRole("listbox", { name: "Models" })).toBeVisible();
  await model.hover();
  await page.mouse.wheel(0, 100);
  await expect(page.getByRole("option", { selected: true })).toContainText("Sonnet 5");
  await model.hover();
  await page.mouse.wheel(0, -100);
  await expect(page.getByRole("option", { selected: true })).toContainText("GPT 6 Astra");
});
