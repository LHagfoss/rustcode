import type { Page } from "@playwright/test";
import {
  draftOf,
  expect,
  expectBlockedComposer,
  openApprovalFeedback,
  openThread,
  openView,
  test,
} from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

function sidebar(page: Page) {
  return page.getByRole("complementary", { name: "Threads" });
}

test("opens the Dashboard with activity and pull requests", async ({ page }) => {
  await openView(page, "Show the dashboard");
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Activity" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Pull requests" })).toBeVisible();
});

test("opens Autopilots with expandable activity, paused group, and priority groups", async ({ page }) => {
  await openView(page, "Show Autopilots");
  const activity = page.getByRole("region", { name: "Autopilots at a glance" });
  await expect(activity).toBeHidden();
  await page.getByText("Show activity").click();
  await expect(activity).toBeVisible();
  await expect(page.getByRole("region", { name: "Paused" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Priority 1" })).toBeVisible();
  await page.getByRole("button", { name: "New autopilot" }).click();
  await expect(page.getByRole("dialog").getByRole("textbox", { name: "Name", exact: true })).toBeFocused();
  await expect(page.getByRole("textbox", { name: "Runbook" })).toBeVisible();
  await expect(page.getByRole("dialog").getByLabel("Time", { exact: true })).toHaveValue("09:00");
  const dialog = page.getByRole("dialog");
  const results = dialog.getByRole("radiogroup", { name: "Results" });
  await results.getByRole("radio", { name: "History" }).click();
  await expect(dialog.getByText(/Archive completed threads/)).toBeVisible();
  await results.getByRole("radio", { name: "Keep all" }).click();
  await expect(dialog.getByText(/Keep every new thread/)).toBeVisible();
  await dialog.getByText("Add schedule", { exact: true }).click();
  await expect(dialog.getByLabel("Time", { exact: true })).toHaveValue("17:00");
  const extra = dialog.getByRole("switch", { name: "Enable schedule 2" });
  await extra.click();
  await expect(extra).toHaveAttribute("aria-checked", "false");
  await dialog.getByRole("button", { name: "Remove schedule 2" }).click();
  await expect(dialog.getByLabel("Time", { exact: true })).toHaveValue("09:00");
});

test("reviews an autopilot suggestion and restores a previous runbook as a draft", async ({ page }) => {
  await openView(page, "Show Autopilots");
  await page.getByRole("button", { name: "CI watch", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const runbook = dialog.getByRole("textbox", { name: "Runbook" });
  const original = await runbook.inputValue();
  await dialog.getByRole("radio", { name: "Memory" }).click();
  await dialog.getByRole("button", { name: "Pin", exact: true }).first().click();
  await expect(dialog.getByLabel("Pinned memory")).toHaveValue(/Checked runs/);
  const changes = dialog.getByRole("radio", { name: /Improvements/ });
  await changes.click();
  await dialog.getByText("Review in runbook").click();
  await expect(runbook).toHaveValue(/Group repeated failures/);
  await dialog.getByRole("button", { name: /^Save/ }).click();
  await expect(dialog.getByText("Saved", { exact: true })).toBeVisible();
  await changes.click();
  await dialog.getByText("Most recent version").click();
  await dialog.getByText("Restore as draft").first().click();
  await expect(runbook).toHaveValue(original);
  await expect(dialog.getByText("Unsaved changes")).toBeVisible();
});

test("declines one of two pending approvals", async ({ page }) => {
  await openThread(page, "Add the login form");
  const main = page.locator("main");
  const dock = main.getByRole("region", { name: "Pending requests" });
  const approvals = dock.getByLabel("Approval needed", { exact: true });
  await expect(approvals).toHaveCount(2);
  await expect(dock.getByRole("button", { name: /^Deny/ })).toHaveCount(1);

  await openThread(page, "Bump the bun lockfile");
  await expect(dock).toHaveCount(0);
  await openThread(page, "Add the login form");
  await expect(approvals).toHaveCount(2);
  await expect(page.locator("[data-toast]")).toHaveCount(0);
  await main.getByRole("log", { name: "Add the login form" }).press("Escape");
  await expect(approvals).toHaveCount(1);
  await expect(dock).toContainText("LoginForm.tsx");
});

test("keeps the pending approval visible while composer suggestions own the keys", async ({ page }) => {
  await openThread(page, "Add the login form");
  const dock = page.getByRole("region", { name: "Pending requests" });
  const allow = dock.getByRole("button", { name: /^Allow once/ });
  const composer = page.getByRole("textbox", { name: "Message" });
  const drawer = page.getByRole("listbox");
  await expect(allow).toBeVisible();
  await openApprovalFeedback(page);
  const original = (await dock.textContent()) ?? "";

  for (const draft of ["/", "@", "#", "/no-such-command"]) {
    await composer.fill(draft);
    await expect(drawer).toBeVisible();
    await expect
      .poll(async () => {
        const [list, requests] = await Promise.all([drawer.boundingBox(), dock.boundingBox()]);
        return !!list && !!requests && list.y + list.height <= requests.y;
      })
      .toBe(true);
    await allow.click({ trial: true });
    if (draft === "/no-such-command") {
      await composer.press("Enter");
      await expect.poll(() => draftOf(composer)).toBe(draft);
    }
    await composer.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect.poll(() => draftOf(composer)).toBe(draft);
    await expect(dock).toHaveText(original);
  }
});

test("requires deliberate approval of a destructive request", async ({ page }) => {
  await openThread(page, "Add the login form");
  const dock = page.getByRole("region", { name: "Pending requests" });
  const log = page.getByRole("log", { name: "Add the login form" });
  const allow = dock.getByRole("button", { name: /^Allow once/ });
  await expect(dock.getByRole("button", { name: /^Deny/ })).toHaveAttribute("aria-keyshortcuts", "Escape");

  for (const key of ["Enter", "1", "2"]) {
    await log.press(key);
    await expect(dock).toContainText("Destructive");
  }

  const composer = page.getByRole("textbox", { name: "Message" });
  await expectBlockedComposer(page);
  await openApprovalFeedback(page);
  await composer.fill("");
  for (const key of ["Enter", "1", "2"]) {
    await composer.press(key);
    await expect(dock).toContainText("Destructive");
  }

  await dock.getByRole("button", { name: "More options" }).press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Allow 1 of 2 waiting" })).toBeVisible();
  await page.keyboard.press("2");
  await expect(dock).toContainText("Destructive");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await composer.fill("Review the changes first");
  await dock.getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "Cancel feedback" }).click();
  await expectBlockedComposer(page);
  await expect(dock).toContainText("Destructive");
  await allow.press("Enter");
  await expect(dock.getByRole("region", { name: "Approval needed" })).toContainText("LoginForm.tsx");
  await expectBlockedComposer(page);
  await openApprovalFeedback(page);
  await expect.poll(() => draftOf(composer)).toBe("Review the changes first");
  await expect(allow).not.toHaveAttribute("aria-keyshortcuts", "Enter");
  await log.press("Enter");
  await expect(dock).toContainText("LoginForm.tsx");
  await composer.fill("");
  await expect(allow).toHaveAttribute("aria-keyshortcuts", "Enter");
  await log.press("Enter");
  await expect(dock).toHaveCount(0);
});

test("bulk approval leaves the destructive request pending", async ({ page }) => {
  await openThread(page, "Add the login form");
  const dock = page.getByRole("region", { name: "Pending requests" });
  await dock.getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "Allow 1 of 2 waiting" }).click();

  await expect(dock).toContainText("Destructive");
  await expect(dock).not.toContainText("LoginForm.tsx");
  await expect(dock.getByRole("button", { name: "More options" })).toHaveCount(0);
  await expect(dock.getByRole("button", { name: /^Allow/ })).toHaveCount(1);
  await expect(dock.getByRole("button", { name: "Allow once" })).toBeVisible();
  await dock.getByRole("button", { name: "Deny with feedback" }).click();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
  await dock.getByRole("button", { name: "Cancel feedback" }).click();
  await expectBlockedComposer(page);
});

test("approval shortcuts wait for the current actions to become visible", async ({ page }) => {
  await page.evaluate(() => {
    let index = 0;
    window.IntersectionObserver = class extends IntersectionObserver {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        super(callback, options);
        if (
          !(options?.root instanceof Element) ||
          options.root.getAttribute("aria-label") !== "Pending requests"
        )
          return;
        this.observe = (target) => {
          window.addEventListener(`visibility-${++index}`, (event) => {
            const intersectionRatio = (event as CustomEvent<number>).detail;
            callback([{ target, intersectionRatio } as IntersectionObserverEntry], this);
          });
        };
      }
    };
  });
  const report = (index: number, ratio: number) =>
    page.evaluate(
      ([i, detail]) => window.dispatchEvent(new CustomEvent(`visibility-${i}`, { detail })),
      [index, ratio],
    );
  await openThread(page, "Add the login form");
  const log = page.getByRole("log", { name: "Add the login form" });
  const dock = page.getByRole("region", { name: "Pending requests" });
  const deny = dock.getByRole("button", { name: /^Deny/ });
  await expect(dock).toContainText("Destructive");
  await expect(page.locator("[data-toast]")).toHaveCount(0);
  await log.press("Enter");
  await expect(dock).toContainText("Destructive");
  await report(1, 1);
  await expect(deny).toHaveAttribute("aria-keyshortcuts", "Escape");
  await log.press("Escape");
  await expect(dock).not.toContainText("Destructive");
  await expect(deny).not.toHaveAttribute("aria-keyshortcuts", "Escape");
  await report(1, 1);
  await log.press("1");
  await expect(dock).toContainText("LoginForm.tsx");
  await report(2, 1);
  await expect(deny).toHaveAttribute("aria-keyshortcuts", "Escape");
  await report(1, 0);
  await log.press("Escape");
  await expect(dock).toHaveCount(0);
});

test("settles a thread from the sidebar", async ({ page }) => {
  const aside = sidebar(page);
  const shelf = aside.getByRole("button", { name: "Settled", exact: true });
  await shelf.click();
  const settled = aside.getByRole("region", { name: "Settled" }).locator("[data-row-id]");
  await expect(settled).toHaveCount(9);
  const search = aside.getByRole("textbox", { name: "Search settled threads" });
  await expect(search).toBeFocused();
  await expect(aside.getByRole("region", { name: "Threads" })).toHaveCount(0);
  await search.fill("dark mode");
  await expect(settled).toHaveCount(1);
  await search.press("Escape");
  await expect(search).toHaveCount(0);
  for (const title of ["Bump the bun lockfile", "Give the settings panel a search field"]) {
    const row = aside.locator("[data-glide-row]").filter({ hasText: title });
    await expect(async () => {
      await row.hover();
      await row.getByRole("button", { name: "Settle", exact: true }).click({ timeout: 2_000 });
    }).toPass();
    await expect(aside.getByText(title)).toHaveCount(0);
  }

  await shelf.click();
  await settled.nth(9).scrollIntoViewIfNeeded();
  await expect(settled).toHaveCount(11);
  await expect(settled.filter({ hasText: "Bump the bun lockfile" })).toBeVisible();
});

test("keeps the dock button on compact Thread info when the header toggle is hidden", async ({ page }) => {
  await expect(page.locator('.rc-dither[data-ready="true"]').first()).toBeAttached();
  await page.evaluate(() => {
    localStorage.setItem(
      "rustcode.headerButtons",
      JSON.stringify({ shown: ["plan"], known: ["plan", "details"] }),
    );
  });
  await page.reload();
  await openThread(page, "Add the login form");
  const floating = page.getByRole("complementary", { name: "Thread info" });
  await expect(floating).toBeVisible();
  await expect(page.getByRole("button", { name: "Thread info", exact: true })).toHaveCount(0);
  await floating.getByRole("button", { name: "Dock full panel" }).click();
  await expect(page.getByRole("complementary", { name: "Side panel" })).toBeVisible();
});

test("shows a thread's pull request and opens its changes", async ({ page }) => {
  await openThread(page, "Add the login form");
  const floating = page.getByRole("complementary", { name: "Thread info" });
  await expect(floating).toBeVisible();
  await expect(floating.getByText("Checks failing")).toBeVisible();
  await page.getByRole("button", { name: "Thread info", exact: true }).click();

  const lists = page.getByRole("navigation", { name: "Thread lists" });
  await expect(lists.getByText("Checks failing")).toBeVisible();

  await lists.getByRole("button", { name: /^Pull requests/ }).click();
  await expect(page.getByText("feat(desktop): add the login form")).toBeVisible();
  await page.getByRole("button", { name: "Back to Thread info" }).click();

  await lists.getByRole("button", { name: /^Changes/ }).click();
  await page.getByRole("button", { name: "Open diff", exact: true }).click();
  await expect(page.getByText("Changes (3)")).toBeVisible();
  await expect(page.getByRole("button", { name: "src/ui/Composer.tsx", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByRole("button", { name: "Open thread", exact: true })).toBeVisible();
});

test("switches a thread's model", async ({ page }) => {
  await openThread(page, "Add the login form");
  await openApprovalFeedback(page);
  const model = page.getByRole("button", { name: "Model", exact: true });
  await expect(model).toContainText("GPT 6 Astra");

  await model.click();
  await page.getByRole("option", { name: "GPT 6 Luna" }).first().click();
  await expect(model).toContainText("GPT 6 Luna");
});

test("keeps keyboard focus in the narrow side sheet until Escape", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 820 });
  await page.evaluate(() => localStorage.setItem("rustcode.tabMovesFocus", "1"));
  await openThread(page, "Add the login form");
  const toggle = page.locator("main [data-panel-toggle]");
  await toggle.focus();
  await page.keyboard.press("Enter");
  const sheet = page.getByRole("dialog", { name: "Side panel" });
  await expect(sheet).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(sheet.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Tab");
  await expect(sheet.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
});

test("Enter on Manage harnesses leaves the highlighted model alone", async ({ page }) => {
  await page.getByRole("button", { name: "Model", exact: true }).click();
  const search = page.getByLabel("Search models");
  await search.fill("Luna");
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(search).toBeFocused();
  await search.press("ArrowDown");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Manage harnesses" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Harnesses", level: 1 })).toBeVisible();
});
