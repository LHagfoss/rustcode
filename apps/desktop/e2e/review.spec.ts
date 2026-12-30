import type { Page } from "@playwright/test";
import { expect, expectBlockedComposer, openApprovalFeedback, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Thread list" })
    .getByRole("button", { name: /^Add the login form,/ })
    .click();
  await expect(chat(page).getByRole("heading", { name: "Add the login form", level: 1 })).toBeVisible();
});

function chat(page: Page) {
  return page.getByRole("main", { name: "Chat" });
}

function floatingInfo(page: Page) {
  return page.getByRole("complementary", { name: "Thread info" });
}

function panel(page: Page) {
  return page.getByRole("complementary", { name: "Side panel" });
}

test("shows the worktree's branch and folder for a thread", async ({ page }) => {
  await expect(floatingInfo(page)).toBeVisible();
  await expect(floatingInfo(page)).toContainText("feat/login-form");
  await floatingInfo(page)
    .getByRole("button", { name: /^Project (rustcode|feat-login-form)$/ })
    .click();
  await expect(page.getByRole("menu", { name: /^Project: / })).toBeVisible();
});

test("shows compact Thread info beside the chat and docks from the header toggle", async ({ page }) => {
  const toggle = chat(page).getByRole("button", { name: "Thread info", exact: true });
  await page.setViewportSize({ width: 1512, height: 945 });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  const mainBox = await chat(page).boundingBox();
  expect(mainBox).not.toBeNull();
  await expect(floatingInfo(page)).toBeVisible();
  await expect
    .poll(async () => {
      const box = await floatingInfo(page).boundingBox();
      return box ? box.x >= mainBox!.x && box.x + box.width <= mainBox!.x + mainBox!.width : false;
    })
    .toBe(true);

  const duplicateKeys: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("two children with the same key")) duplicateKeys.push(message.text());
  });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(panel(page)).toBeVisible();
  await expect(floatingInfo(page)).toHaveCount(0);
  await expect(panel(page).getByRole("button", { name: "Project worktrees" })).toHaveCount(1);
  expect(duplicateKeys).toEqual([]);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(floatingInfo(page)).toBeVisible();
});

test("Escape dismisses the compact usage tooltip before releasing focus", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("rustcode.tabMovesFocus", "1"));
  const pull = floatingInfo(page).getByRole("button", { name: /Checks failing/ });
  const usage = floatingInfo(page).locator("[data-floating-thread-stats]");
  const tip = page.getByRole("tooltip");

  await pull.press("Tab");
  await expect(usage).toBeFocused();
  await expect(tip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tip).toHaveCount(0);
  await expect(usage).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(usage).not.toBeFocused();

  await pull.press("Tab");
  await expect(tip).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await expect(panel(page)).toBeVisible();
});

test("reviews the command and queued diff above the composer while reading earlier messages", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1080, height: 560 });
  const log = chat(page).getByRole("log");
  const dock = chat(page).getByRole("region", { name: "Pending requests" });
  const bar = dock.getByRole("region", { name: "Approval needed" });
  await expect(bar.getByText("rm -rf node_modules && bun install", { exact: true })).toBeVisible();
  await expect(bar.getByText("deletes a directory and its contents")).toBeVisible();
  await expect(log.getByLabel("Approval needed")).toHaveCount(0);
  await log.evaluate((el) => el.scrollTo(0, 0));
  await expect(bar).toBeInViewport({ ratio: 1 });
  const field = chat(page).getByRole("textbox", { name: "Message" });
  await expectBlockedComposer(page);
  await openApprovalFeedback(page);
  await expect(field).toBeInViewport();
  expect(await dock.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThan(
    await field.evaluate((el) => el.getBoundingClientRect().top),
  );
  await bar.getByRole("button", { name: /Run rm -rf node_modules/ }).click();
  await expect(bar.getByText("deletes a directory and its contents")).toBeVisible();
  await expect(bar.getByText(/worktrees\/rustcode\/feat-login-form$/)).toBeVisible();

  const queue = dock.getByRole("button", { name: "Pending requests, 1 of 2" });
  const queued = dock.getByRole("button", { name: /LoginForm.tsx 2 of 2$/ });
  await expect(queued).toBeHidden();
  await queue.click();
  await expect(queue).toHaveAttribute("aria-expanded", "true");
  await queued.click();
  await expect(dock.getByText("disabled={!email}")).toBeVisible();
  await expect(dock).toBeInViewport({ ratio: 1 });
  await field.fill("Keep the existing installation.\n".repeat(16));
  await expect(dock).toBeInViewport({ ratio: 1 });
  await expect(field).toBeInViewport();
  await field.fill("");

  await bar.getByRole("button", { name: /^Deny/ }).click();
  await bar.getByRole("button", { name: /LoginForm.tsx/ }).click();
  await expect(bar.getByText("disabled={!email}")).toBeVisible();
});

test("lists the thread's changed files in the Changes tab", async ({ page }) => {
  await expect(floatingInfo(page)).toBeVisible();
  await floatingInfo(page)
    .getByRole("button", { name: /^Changes/ })
    .click();

  await expect(panel(page).getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "true");
  await expect(panel(page).getByText("LoginForm.tsx").first()).toBeVisible();
});

test("starts with a folded file diff and opens it on demand", async ({ page }) => {
  await expect(floatingInfo(page)).toBeVisible();
  await floatingInfo(page)
    .getByRole("button", { name: /^Changes/ })
    .click();
  const file = panel(page).getByRole("button", { name: "src/ui/LoginForm.tsx", exact: true });
  const line = panel(page).getByText('<button type="submit">Sign in</button>');
  await expect(file).toHaveAttribute("aria-expanded", "false");
  await expect(line).toHaveCount(0);

  await file.click();
  await expect(file).toHaveAttribute("aria-expanded", "true");
  await expect(line).toBeVisible();

  await file.click();
  await expect(file).toHaveAttribute("aria-expanded", "false");
  await expect(line).toHaveCount(0);
});

test("stages one changed file", async ({ page }) => {
  await expect(floatingInfo(page)).toBeVisible();
  await floatingInfo(page)
    .getByRole("button", { name: /^Changes/ })
    .click();
  await panel(page).getByRole("button", { name: "Stage src/app.ts" }).click();
  await expect(panel(page).getByText(/^Staged \(1\)/)).toBeVisible();
  await expect(panel(page).getByText(/Unstaged \(2\)/)).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Unstage src/app.ts" })).toBeVisible();
});

test("declines a destructive command and moves to the next approval", async ({ page }) => {
  const bar = chat(page).getByRole("region", { name: "Approval needed" });
  await expect(bar).toContainText("rm -rf node_modules");

  await bar.getByRole("button", { name: /^Deny/ }).click();

  await expect(chat(page).getByRole("region", { name: "Approval needed" })).not.toContainText(
    "rm -rf node_modules",
  );
  await expect(chat(page).getByRole("region", { name: "Approval needed" })).toContainText("LoginForm.tsx");
});

test("offers a paired remote machine when moving a thread", async ({ page }) => {
  await expect(floatingInfo(page)).toBeVisible();
  await floatingInfo(page).getByRole("button", { name: "This Mac" }).click();

  const menu = page.getByRole("menu", { name: "Move this thread to" }).first();
  await expect(menu.getByRole("menuitemradio", { name: /^This Mac/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(menu.getByRole("menuitemradio", { name: /^Lars's Linux box/ })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});
