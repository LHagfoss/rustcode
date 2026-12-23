import { expect, test } from "./fixtures";

test.use({ viewport: { width: 393, height: 800 } });

test("the phone shows one decision and advances to the next approval in place", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /^Add the login form/ }).click();
  const approval = page.getByRole("region", { name: "Approval needed" });
  const deny = page.getByRole("button", { name: /^Deny/ });
  await expect(approval).toContainText("Destructive");
  await expect(deny).toHaveCount(1);
  await expect(page.getByText("Waiting for approval")).toBeVisible();

  await deny.click();
  await expect(approval).toContainText("edit src/ui/LoginForm.tsx");
  await expect(approval).not.toContainText("Destructive");
  await expect(page.getByText("Waiting for approval")).toHaveCount(0);
  await deny.click();
  await expect(approval).toHaveCount(0);
  await expect(page.getByLabel("Answer sent")).toHaveCount(1);
});

test("a blocking phone question gives the composer back with its draft intact", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("rustcode.drafts", JSON.stringify({ "mock-thread-claude": "Keep this draft" }));
  });
  await page.goto("/");
  await page.getByRole("button", { name: /^Tidy the pricing page copy/ }).click();
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  const answer = page.getByRole("button", { name: /^Plain and short/ });
  await expect(answer).toBeVisible();
  await expect(composer).toBeHidden();
  await answer.click();
  await expect(composer).toHaveValue("Keep this draft");
  await expect(page.getByText("Plain and short", { exact: true })).toBeVisible();
});
