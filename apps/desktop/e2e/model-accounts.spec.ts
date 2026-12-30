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
  await expect(account).toContainText("Paral");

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
  await expect(account).toContainText("Personal 1");
  await expect(effort).toContainText("High");
});
