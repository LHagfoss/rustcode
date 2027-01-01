import { expect, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

test("chooses how much a new thread may do without asking", async ({ page }) => {
  const main = page.getByRole("main");
  const permissions = main.getByRole("button", { name: /^Permissions/ });
  const footer = main.locator(".rc-composer-footer");
  await expect(footer).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await permissions.click();
  await expect(page.getByRole("menuitemradio", { name: /^Ask/ })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemradio", { name: /^Auto-edit/ }).click();

  await expect(main.getByRole("button", { name: "Permissions: Auto-edit" })).toBeVisible();
});

test("starts a new thread in another project folder", async ({ page }) => {
  await page.evaluate(() => {
    const projects = Object.fromEntries(
      ["alpha", "beta", "gamma"].map((name) => [`/code/${name}`, { registeredAt: 1 }]),
    );
    localStorage.setItem("rustcode.projects", JSON.stringify(projects));
  });
  const main = page.getByRole("main");
  await main.getByRole("button", { name: /^Project folder/ }).click();
  await page.keyboard.type("web");
  await expect(page.getByPlaceholder("Search folders")).toHaveValue("web");
  await page.getByRole("menuitem", { name: /^website/ }).click();

  await expect(main.getByRole("button", { name: "Project folder: website" })).toBeVisible();
  await expect(main.getByRole("heading", { name: /website \(change folder\)/ })).toBeVisible();
});

test("shows the matching sidebar folder and keeps explicit choices when projects change", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Thread options" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Project folders" }).click();
  await page.getByRole("button", { name: "Thread options" }).click();
  await page.getByRole("menuitem", { name: "Create folders from repositories" }).click();
  await page.keyboard.press("Escape");
  const project = page.getByRole("main").getByRole("button", { name: /^Project folder/ });
  const folder = page.getByRole("combobox", { name: "Sidebar folder" });
  await project.click();
  await page.getByRole("menuitem", { name: /^website/ }).click();
  await project.click();
  await expect(folder).toHaveText("Auto · website");
  await folder.click();
  await page.getByRole("option", { name: "Keep loose" }).click();
  await page
    .getByRole("menuitem", { name: /^rustcode/ })
    .first()
    .click();
  await project.click();
  await expect(folder).toHaveText("Keep loose");
});

test("runs a new thread in a worktree of its own", async ({ page }) => {
  const main = page.getByRole("main");
  const worktree = main.getByRole("button", { name: "Run in a new worktree" });
  await expect(worktree).toHaveAttribute("aria-pressed", "false");
  await worktree.click();

  await expect(worktree).toHaveAttribute("aria-pressed", "true");
});

test("opens a new thread from an open one with the shortcut", async ({ page }) => {
  await page
    .getByRole("complementary", { name: "Threads" })
    .getByRole("button", { name: /^Give the settings panel a search field/ })
    .click();
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Give the settings panel a search field" })).toBeVisible();

  await page.keyboard.press("Meta+n");

  await expect(main.getByRole("heading", { name: "New thread", level: 1 })).toBeVisible();
  await expect(main.getByRole("textbox", { name: "Message" })).toBeFocused();
});

test("keeps an open thread's composer to its card and its details in Thread info", async ({ page }) => {
  await page
    .getByRole("complementary", { name: "Threads" })
    .getByRole("button", { name: /^Give the settings panel a search field/ })
    .click();
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Give the settings panel a search field" })).toBeVisible();
  await expect(main.locator(".rc-composer-footer")).toHaveCount(0);

  const info = page.getByRole("complementary", { name: "Thread info" });
  await expect(info).toBeVisible();
  await info.getByRole("button", { name: /^Permissions/ }).click();
  await expect(page.getByRole("menuitemradio", { name: /^Ask/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await info.getByRole("button", { name: /rustcode$/ }).click();
  await expect(page.getByRole("menu", { name: "Project: rustcode" })).toBeVisible();
  await page.keyboard.press("Escape");

  await expect(info.getByRole("button", { name: "Dock full panel" })).toHaveCount(0);
  await main.getByRole("button", { name: "Thread info", exact: true }).click();
  const docked = page.getByRole("complementary", { name: "Side panel" });
  await expect(docked).toBeVisible();
  await docked.getByRole("button", { name: "Float compact card" }).click();
  await expect(info).toBeVisible();
});

test("collapses the open thread's folder and keeps its place in the sidebar", async ({ page }) => {
  await page.getByRole("button", { name: "Thread options" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Project folders" }).click();
  await page.getByRole("button", { name: "Thread options" }).click();
  await page.getByRole("menuitem", { name: "Create folders from repositories" }).click();
  await page.keyboard.press("Escape");
  const project = page
    .locator('[data-project-id^="folder-"]')
    .filter({ has: page.locator("[data-project-handle]").filter({ hasText: "rustcode" }) });
  const folder = project.locator("[data-project-handle]");
  const title = "Give the settings panel a search field";
  const thread = project.getByRole("button", { name: new RegExp(`^${title}`) });
  await thread.click();
  const conversation = page.getByRole("main").getByRole("heading", { name: title });

  await folder.locator("svg").last().click();
  await expect(folder).toHaveAttribute("aria-expanded", "false");
  await expect(folder).toHaveAccessibleDescription("Contains the open thread");
  await expect(project.locator("[data-row-id]")).toHaveCount(1);
  await expect(thread).toBeVisible();
  await expect(thread).toHaveAttribute("aria-current", "page");
  await expect(conversation).toBeVisible();

  await folder.press("Enter");
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  await expect(thread).toBeVisible();
  await expect(conversation).toBeVisible();
});

test("project folders stay collapsible after drag, interrupted press, and rapid toggles", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Thread options" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Project folders" }).click();
  await page.getByRole("button", { name: "Thread options" }).click();
  await page.getByRole("menuitem", { name: "Create folders from repositories" }).click();
  await page.keyboard.press("Escape");

  const projects = page.locator("[data-project-id]");
  const first = projects.nth(0).locator("[data-project-handle]");
  await expect(first).toHaveAttribute("aria-expanded", "true");

  const capturesOnPlainClick = await page.evaluate(() => {
    let calls = 0;
    const orig = Element.prototype.setPointerCapture;
    Element.prototype.setPointerCapture = function (...args) {
      calls += 1;
      return orig.apply(this, args);
    };
    const handle = document.querySelector<HTMLElement>("[data-project-id] [data-project-handle]")!;
    const rect = handle.getBoundingClientRect();
    const init = {
      bubbles: true,
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
      clientX: rect.left + 12,
      clientY: rect.top + 12,
    };
    handle.dispatchEvent(new PointerEvent("pointerdown", init));
    window.dispatchEvent(new PointerEvent("pointerup", init));
    Element.prototype.setPointerCapture = orig;
    return calls;
  });
  expect(capturesOnPlainClick).toBe(0);

  await page.evaluate(() => {
    const handle = document.querySelector<HTMLElement>("[data-project-id] [data-project-handle]")!;
    handle.click();
    handle.click();
    const fold = document.querySelector("[data-project-id] [data-fold]");
    fold?.dispatchEvent(new TransitionEvent("transitionend", { propertyName: "grid-template-rows" }));
  });
  await expect(first).toHaveAttribute("aria-expanded", "true");
  await expect(projects.nth(0).locator("[data-fold]")).toBeVisible();

  await page.evaluate(() => {
    const handle = document.querySelector<HTMLElement>("[data-project-id] [data-project-handle]")!;
    const rect = handle.getBoundingClientRect();
    handle.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        isPrimary: true,
        pointerId: 7,
        pointerType: "mouse",
        clientX: rect.left + 12,
        clientY: rect.top + 12,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        button: 0,
        isPrimary: true,
        pointerId: 7,
        pointerType: "mouse",
        clientX: rect.left + 12,
        clientY: rect.top + 32,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        isPrimary: true,
        pointerId: 7,
        pointerType: "mouse",
        clientX: rect.left + 12,
        clientY: rect.top + 32,
      }),
    );
  });
  await first.focus();
  await first.press("Enter");
  await expect(first).toHaveAttribute("aria-expanded", "false");

  await first.click();
  await expect(first).toHaveAttribute("aria-expanded", "true");
});

test("switches directly from the account picker to effort and model", async ({ page }) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Model").click();
  await page.getByRole("option", { name: "GPT 6 Luna" }).last().click();
  for (const name of ["Effort", "Model"]) {
    await button("Account").click();
    await expect(page.getByRole("menu", { name: "Account" })).toBeVisible();
    await button(name).click();
    await expect(page.getByRole("menu", { name: "Account" })).toBeHidden();
    await expect(page.getByRole("dialog", { name, exact: true })).toBeVisible();
  }
});

test("scrolls the effort button in both directions without opening the picker", async ({ page }) => {
  const effort = page.getByRole("button", { name: "Effort", exact: true });
  await expect(effort).toHaveText("Medium");
  await effort.hover();
  await page.mouse.wheel(0, -100);
  await expect(effort).toHaveText("High");
  await page.mouse.wheel(0, 100);
  await expect(effort).toHaveText("Medium");
  await expect(page.getByRole("dialog", { name: "Effort" })).toBeHidden();
  await effort.click();
  const slider = page.getByRole("slider");
  await expect(slider).toHaveAttribute("aria-valuetext", "Medium");
  await page.mouse.wheel(0, -100);
  await expect(slider).toHaveAttribute("aria-valuetext", "High");
});
