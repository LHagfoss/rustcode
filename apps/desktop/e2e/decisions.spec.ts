import type { Page } from "@playwright/test";
import { draftOf, expect, openView, test } from "./fixtures";

async function openDecisionsDashboard(page: Page) {
  await openView(page, "Show the dashboard");
  const decision = page
    .getByRole("region", { name: "Needs you" })
    .getByRole("button", { name: /Fix the composer focus ring/ });
  await expect(decision).toBeVisible();
  return decision;
}

test("reviews decisions across projects and returns to the original draft", async ({ page }) => {
  await page.goto("/?scenario=decisions");
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Draft for the release notes");
  const decision = await openDecisionsDashboard(page);

  const dock = page.getByRole("region", { name: "Pending requests" });
  const review = page.getByRole("region", { name: "Review requests" });
  await decision.click();
  await expect(review).toContainText("This computer · 2 waiting threads");
  await expect(dock.locator("[data-review-request]")).toBeFocused();
  await dock.getByRole("button", { name: /^Deny/ }).click();
  await expect(review).toContainText("Request no longer pending");
  await expect(review).toContainText("1 waiting thread");
  await composer.fill("/");
  await expect(page.getByRole("listbox")).toBeVisible();
  await review.getByRole("button", { name: "Next" }).click();
  await expect(review).toContainText("Tidy the pricing page copy");
  await expect(dock).toContainText("Which tone should the pricing blurbs use?");
  await review.getByRole("button", { name: "Return to thread" }).click();
  await expect.poll(() => draftOf(composer)).toBe("Draft for the release notes");
});

test("reviews blocked Compare candidates and keeps a completed answer", async ({ page }) => {
  await page.goto("/?scenario=decisions");
  await openDecisionsDashboard(page);
  await openView(page, "Compare: Review the candidates");
  const compare = page.getByRole("main", { name: "Compare" });
  const blocked = compare.getByRole("article").filter({ hasText: "Needs you" });
  await expect(blocked).toHaveCount(2);
  for (const card of await blocked.all()) {
    await expect(card.getByRole("button", { name: "Keep this" })).toBeDisabled();
    await expect(card.getByRole("button", { name: "Review request" })).toBeEnabled();
  }
  await expect(
    compare
      .getByRole("article")
      .filter({ hasNotText: /Needs you|The lockfile is ready to review/ })
      .getByRole("button", { name: "Keep this" }),
  ).toBeDisabled();
  await blocked.first().getByRole("button", { name: "Review request" }).click();
  await expect(page.getByRole("region", { name: "Pending requests" })).toBeVisible();

  await openView(page, "Compare: Review the candidates");
  const completed = compare.getByRole("article").filter({ hasText: "The lockfile is ready to review." });
  await completed.getByRole("button", { name: "Keep this" }).click();
  await expect(completed.getByRole("button", { name: "Kept" })).toBeDisabled();
});

test("opens a waiting delegate from Thread info and returns to its caller", async ({ page }) => {
  await page.goto("/?scenario=decisions");
  await openDecisionsDashboard(page);
  await openView(page, "Compare: Review the candidates");
  await page.getByRole("button", { name: "Back to the thread", exact: true }).click();
  const caller = page.getByRole("log", { name: "Rename the worktree helper" });
  await expect(caller).toBeVisible();
  const lists = page.getByRole("navigation", { name: "Thread lists" });
  if (!(await lists.isVisible())) {
    await page.getByRole("button", { name: "Thread info", exact: true }).click();
  }
  await lists.getByRole("button", { name: /Delegates/ }).click();
  await page
    .getByRole("region", { name: "Delegates" })
    .getByRole("button", {
      name: /Fix the composer focus ring/,
    })
    .click();
  const review = page.getByRole("region", { name: "Review requests" });
  await expect(review).toContainText("Fix the composer focus ring");
  await expect(page.getByRole("region", { name: "Pending requests" })).toContainText("Composer.tsx");
  await review.getByRole("button", { name: "Return to thread" }).click();
  await expect(caller).toBeVisible();
});
