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
  await expect(approval.getByText("deletes a tree")).toBeInViewport({ ratio: 1 });
  expect(await dock.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await approval.getByRole("button", { name: "More options" }).click();
  await expect(page.getByRole("menuitem", { name: "Allow 1 of 2 waiting" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Always allow" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(log.getByLabel("Approval needed")).toHaveCount(0);
  await expect(dock).toBeInViewport({ ratio: 1 });
  await expect(dock).toContainText("2 of 2");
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
  await expect(dock).toContainText("2 of 2");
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
