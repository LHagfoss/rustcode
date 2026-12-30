import { expect, test } from "./fixtures";

test("keeps a compact review and the selected hunk across panel layouts and tabs", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Thread list" })
    .getByRole("button", { name: /^Add the login form,/ })
    .click();
  await page
    .getByRole("main", { name: "Chat" })
    .getByRole("button", { name: "Thread info", exact: true })
    .click();

  const panel = page.getByLabel("Side panel", { exact: true });
  const tab = (name: string) => panel.getByRole("tab", { name, exact: true });
  const resize = async () => {
    await page.setViewportSize({ width: 980, height: 850 });
    await expect(page.getByRole("dialog", { name: "Side panel" })).toBeVisible();
    await page.setViewportSize({ width: 981, height: 850 });
    await expect(page.getByRole("complementary", { name: "Side panel" })).toBeVisible();
  };
  await page.setViewportSize({ width: 981, height: 850 });
  await tab("Pull requests").click();
  await panel.getByRole("button", { name: /#2795/ }).click();
  await panel.getByRole("button", { name: "More pull request actions" }).click();
  await page.getByRole("menuitem", { name: "Write a review" }).click();

  const review = panel.getByRole("textbox", { name: "Review", exact: true });
  const verdict = panel.getByRole("radio", { name: "Request changes" });
  await review.fill("Please add a regression test for the login form.");
  await verdict.click();
  await panel.getByRole("radio", { name: /^Diff/ }).click();

  const file = panel.getByRole("region", { name: "apps/desktop/src/ui/Composer.tsx", exact: true });
  await file
    .getByRole("button", { name: /^Comment on (base )?line/ })
    .first()
    .click();
  const inline = file.getByRole("textbox", { name: /^Comment on/ });
  await inline.fill("Keep the focus ring on this hunk.");
  const anchor = await inline.getAttribute("aria-label");

  await resize();
  await tab("Issues").click();
  await tab("Pull requests").click();
  await expect(panel.getByRole("heading", { name: /#2795/ })).toBeVisible();
  await expect(review).toHaveValue("Please add a regression test for the login form.");
  await expect(verdict).toBeChecked();
  await expect(inline).toHaveAttribute("aria-label", anchor!);
  await expect(inline).toHaveValue("Keep the focus ring on this hunk.");

  await tab("Changes").click();
  const change = panel.getByRole("button", { name: "src/app.ts", exact: true }).first();
  await change.click();
  await expect(change).toHaveAttribute("aria-expanded", "true");
  await resize();
  await expect(change).toHaveAttribute("aria-expanded", "true");
});
