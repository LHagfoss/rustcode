import { expect, test } from "./fixtures";

test.use({ viewport: { width: 393, height: 800 } });

test("the phone shows one decision and advances to the next approval in place", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/");
  await page.getByRole("button", { name: /^Add the login form/ }).click();
  const log = page.getByRole("log");
  const dock = page.getByRole("region", { name: "Pending requests" });
  const approval = dock.getByRole("region", { name: "Approval needed" });
  const deny = page.getByRole("button", { name: /^Deny/ });
  await expect(approval).toContainText("Destructive");
  await expect(deny).toHaveCount(1);
  await expect(deny).toBeInViewport({ ratio: 1 });
  await expect(approval.getByText("deletes a directory and its contents")).toBeInViewport({ ratio: 1 });
  expect(await dock.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await approval.getByRole("button", { name: "More options" }).click();
  await expect(page.getByRole("menuitem", { name: "Allow 1 of 2 waiting" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Always allow" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(log.getByLabel("Approval needed")).toHaveCount(0);
  await expect(dock).toBeInViewport({ ratio: 1 });
  await expect(dock.getByText("2 of 2")).toBeHidden();
  await dock.getByRole("button", { name: "Pending requests, 1 of 2" }).click();
  await expect(dock.getByText("2 of 2")).toBeVisible();
  await expect(page.getByText("Waiting for approval")).toBeVisible();

  await deny.click();
  await expect(approval).toContainText("edit src/ui/LoginForm.tsx");
  await expect(log.getByLabel("Answer sent")).toContainText("Denied");
  await expect(approval).not.toContainText("Destructive");
  await expect(page.getByText("Waiting for approval")).toHaveCount(0);
  await deny.click();
  await expect(approval).toHaveCount(0);
  await expect(dock).toHaveCount(0);
  await expect(log.getByLabel("Answer sent")).toHaveCount(1);
});

test("a blocking phone question gives the composer back with its draft intact", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("rustcode.drafts", JSON.stringify({ "mock-thread-claude": "Keep this draft" }));
  });
  await page.goto("/");
  await page.getByRole("button", { name: /^Tidy the pricing page copy/ }).click();
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  const dock = page.getByRole("region", { name: "Pending requests" });
  const answer = dock.getByRole("button", { name: /^Plain and short/ });
  await expect(answer).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop turn" })).toHaveCount(0);
  await expect(composer).toBeHidden();
  await answer.click();
  await expect(composer).toHaveValue("Keep this draft");
  await expect(dock).toHaveCount(0);
  await expect(page.getByRole("log").getByText("Plain and short", { exact: true })).toBeVisible();
});

test("the phone can stop a running turn while a question replaces the composer", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/");
  await page.getByRole("button", { name: /^Bump the bun lockfile/ }).click();
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("I have a question about testing");
  await page.getByRole("button", { name: "Send message" }).click();
  const dock = page.getByRole("region", { name: "Pending requests" });
  await expect(dock).toContainText("Which test runner");
  await expect(composer).toBeHidden();
  await expect(dock.getByRole("button", { name: "Cancel" })).toBeVisible();
  const stop = page.getByRole("button", { name: "Stop turn" });
  await expect(dock.getByRole("button", { name: "Stop turn" })).toHaveCount(1);
  await expect(stop).toBeInViewport({ ratio: 1 });
  await stop.click();
  await expect(dock).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  await expect(page.getByRole("log")).toContainText("Stopped by you");
  await expect(composer).toBeEditable();
});

test("the phone keeps both approvals offline and redirects only the first after reconnecting", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: /^Add the login form/ }).click();
  const dock = page.getByRole("region", { name: "Pending requests" });
  await expect(dock).toContainText("Destructive");
  const log = page.getByRole("log");
  const edit = log.getByRole("button", { name: /LoginForm\.tsx/ }).first();
  await expect(edit).toHaveAttribute("aria-expanded", "false");
  await edit.click();
  await expect(log.locator(".shiki").first()).toBeVisible();
  await context.setOffline(true);
  await expect(dock).toHaveCount(0);
  await context.setOffline(false);
  await expect(dock.getByText("2 of 2")).toBeHidden();
  await dock.getByRole("button", { name: "Pending requests, 1 of 2" }).click();
  await expect(dock.getByText("2 of 2")).toBeVisible();
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Keep the installed dependencies");
  await expect(page.getByText("Sending denies request", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(dock).not.toContainText("Destructive");
  await expect(dock.getByRole("region", { name: "Approval needed" })).toContainText("LoginForm.tsx");
});

test("restoring the last archived thread returns to all threads", async ({ page }) => {
  await page.goto("/");
  const first = "Give the settings panel a search field";
  const actions = (name: string) => page.getByLabel(`Actions for ${name}`, { exact: true });
  const archive = async (name: string) => {
    await actions(name).click();
    await page.getByText("Archive on this device", { exact: true }).click();
  };
  await archive(first);
  const toggle = page.getByText("Archived", { exact: true });
  await toggle.click();
  await actions(first).click();
  await page.getByText("Restore thread", { exact: true }).click();
  await archive("Add the login form");
  await expect(toggle).toBeVisible();
  await expect(actions(first)).toBeVisible();
});

test("phone review keeps the selected file across Back and rotation and scopes drafts to the thread", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.goto("/");
  const changes = page.getByRole("dialog", { name: "Changes" });
  const review = page.getByRole("main", { name: "Review" });
  const openChanges = async (thread: RegExp) => {
    await page.getByRole("button", { name: thread }).first().click();
    await page.getByRole("button", { name: "View changes" }).click();
  };
  const openReview = async () => {
    await changes.getByRole("button", { name: "Review", exact: true }).click();
    await expect(review).toBeVisible();
  };
  const back = page.getByRole("button", { name: "Back to Changes" });
  const note = page.getByRole("textbox", { name: "Review note" });

  await openChanges(/^Fix the composer focus ring/);
  const composer = changes.getByRole("button", { name: /Composer\.tsx/ }).first();
  await composer.click();
  await openReview();
  await expect(review.getByText("src/ui/Composer.tsx", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add note" }).click();
  await note.fill("Keep the composer focused after sending.");
  await back.click();
  await expect(composer).toHaveAttribute("aria-expanded", "true");
  await openReview();

  for (const viewport of [
    { width: 900, height: 430 },
    { width: 393, height: 800 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(review.getByText("src/ui/Composer.tsx", { exact: true })).toBeVisible();
  }
  await page.getByRole("button", { name: "Edit note" }).click();
  await expect(note).toHaveValue("Keep the composer focused after sending.");

  await back.click();
  await changes.getByRole("button", { name: "Close Changes" }).click();
  await page.getByRole("button", { name: "Back to threads" }).click();
  await openChanges(/^Add the login form/);
  await changes
    .getByRole("button", { name: /LoginForm\.tsx/ })
    .first()
    .click();
  await openReview();
  await expect(review.getByRole("heading", { name: /Add the login form/ })).toBeVisible();
  await expect(review.getByText("src/ui/LoginForm.tsx", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add note" }).click();
  await expect(note).toHaveValue("");
});

for (const path of ["/", "/m", "/?view=mobile", "/desk"]) {
  test(`web layout from ${path} can switch and restore the selected thread`, async ({ page }) => {
    await page.goto(path);
    const returnToMobile = page.getByRole("button", { name: "Return to mobile" });
    if (path === "/desk") await returnToMobile.click();

    await page
      .getByRole("button", { name: /^Fix the composer focus ring/ })
      .first()
      .click();
    await page.getByRole("button", { name: "Back to threads" }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Switch to Desktop view" }).click();
    await expect(returnToMobile).toBeVisible();
    await expect(page).toHaveURL(/[?&]view=desktop/);
    const request = page.getByRole("region", { name: "Approval needed" }).first();
    await expect(request).toBeVisible();

    await page.reload();
    await expect(request).toBeVisible();
    await returnToMobile.click();
    await expect(page).toHaveURL(/[?&]view=mobile/);
    const back = page.getByRole("button", { name: "Back to threads" });
    await expect(back).toBeVisible();
    await page.reload();
    await expect(back).toBeVisible();
  });
}
