import type { Page } from "@playwright/test";
import { draftOf, expect, openApprovalFeedback, openThread, send, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
});

function composer(page: Page) {
  return page.getByRole("textbox", { name: "Message" });
}

for (const [title, name] of [
  ["Tidy the pricing page copy", "Your own answer"],
  ["Bump the bun lockfile", "Message"],
] as const) {
  test(`keeps typing in ${name} when the open thread is clicked again`, async ({ page }) => {
    await openThread(page, title);
    const field = page.getByRole("textbox", { name, exact: true });
    await field.fill("Please ad");
    await openThread(page, title);
    await page.keyboard.press("d");
    await page.keyboard.press("Space");
    await page.keyboard.press("Meta+w");
    await expect(field).toBeFocused();
    await expect(field).toHaveJSProperty("value", "Please add ");
  });
}

test("lists slash commands immediately and after the rich editor loads", async ({ page }) => {
  await checkSlashCommands(page);
  await expect(page.locator(".cm-content[data-rc-field]")).toBeVisible();
  await checkSlashCommands(page);
});

test("keeps the plain field's slash and caret when the rich editor takes over", async ({ page }) => {
  const rich = page.locator(".cm-content[data-rc-field]");
  await expect(rich).toBeVisible();
  const setRich = (enabled: boolean) =>
    page.evaluate((on) => {
      localStorage.setItem("rustcode.richComposer", on ? "1" : "0");
      window.dispatchEvent(new Event("rustcode:rich-composer"));
    }, enabled);

  await setRich(false);
  await page.locator("textarea[data-rc-field]").fill("/");
  await setRich(true);
  await expect(rich).toBeFocused();
  await expect(rich).toHaveJSProperty("value", "/");
  await expect(rich).toHaveJSProperty("selectionStart", 1);
  await expect(rich).toHaveJSProperty("selectionEnd", 1);
  await expect(page.getByRole("option", { name: /^\/compact/ })).toBeVisible();
});

test("focuses the text line when switching to an empty draft", async ({ page }) => {
  const field = page.locator(".cm-content[data-rc-field]");
  await field.click();
  await field.blur();
  await field.evaluate((el) => {
    el.addEventListener(
      "focusin",
      () => {
        el.dataset.focusedContainer = String(document.getSelection()?.anchorNode === el);
      },
      { once: true },
    );
  });

  await openThread(page, "Give the settings panel a search field");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("data-focused-container", "false");
  await page.keyboard.type("Hello");
  await expect.poll(() => draftOf(field)).toBe("Hello");
});

test("a new approval cannot consume a draft intended for the previous request", async ({ page }) => {
  await openThread(page, "Add the login form");
  const dock = page.getByRole("region", { name: "Pending requests" });
  const field = composer(page);
  await expect(field).toBeHidden();
  await openApprovalFeedback(page);
  await field.fill("Check validation first");
  await dock.getByRole("button", { name: /^Deny/ }).click();
  await expect(dock.getByLabel("Approval needed", { exact: true })).toHaveCount(1);
  await expect(field).toBeHidden();
  await openApprovalFeedback(page);
  await field.press("Enter");
  await expect(page.getByText("Press Enter again to deny this request and redirect the agent")).toBeVisible();
  await expect.poll(() => draftOf(field)).toBe("Check validation first");
  await field.press("Enter");
  await expect(dock).toContainText("edit src/app.ts");
  await expect(field).toBeHidden();
  await openApprovalFeedback(page);
  await expect.poll(() => draftOf(field)).toBe("");
});

async function checkSlashCommands(page: Page) {
  await composer(page).fill("/");
  const commands = page.getByRole("listbox", { name: "Commands" });
  await expect(commands.getByRole("option", { name: /^\/compact/ })).toBeVisible();
  await expect(commands.getByRole("option", { name: /^\/rename/ })).toBeVisible();

  await composer(page).fill("/comp");
  await expect(commands.getByRole("option", { name: /^\/compact/ })).toBeVisible();
  await expect(commands.getByRole("option", { name: /^\/rename/ })).toHaveCount(0);

  await composer(page).fill("");
  await expect(commands).toHaveCount(0);
}

test("opens the attach menu with files and new-thread actions", async ({ page }) => {
  await page.getByRole("button", { name: "Attach and more" }).click();
  const menu = page.getByRole("menu", { name: "Attach and more" });
  await expect(menu.getByRole("menuitem", { name: /^Attach Files or Images/ })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /^Send Later: ./ })).toBeDisabled();

  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});

test("attaches the image previewed above the plus button and allows removal", async ({ page }) => {
  const button = page.getByRole("button", { name: "Attach and more" });
  await expect(button).toBeVisible();
  await page.evaluate(() => {
    const engine = (globalThis as unknown as { __mockEngine: { setClipboardImage(data: string): void } })
      .__mockEngine;
    engine.setClipboardImage(document.createElement("canvas").toDataURL().split(",")[1]!);
  });
  await button.click();
  const menu = page.getByRole("menu", { name: "Attach and more" });
  const preview = menu.getByRole("menuitem", { name: "Attach clipboard image" });
  await expect(preview).toBeVisible();
  await expect
    .poll(async () => {
      const top = await button.evaluate((el) => el.getBoundingClientRect().top);
      return Math.round(top - (await menu.evaluate((el) => el.getBoundingClientRect().bottom)));
    })
    .toBe(8);
  await preview.click();
  await expect(menu).toBeHidden();
  const image = page.getByRole("img", { name: "Clipboard.png" });
  await expect(image).toBeVisible();
  await page.getByRole("button", { name: "Remove Clipboard.png" }).click();
  await expect(image).toHaveCount(0);
});

test("browses recent Downloads and attaches several images without reopening the menu", async ({ page }) => {
  const button = page.getByRole("button", { name: "Attach and more" });
  await button.click();
  const menu = page.getByRole("menu", { name: "Attach and more" });
  const action = (name: string) => menu.getByRole("menuitem", { name, exact: true });
  await action("Recent images").click();
  await expect(menu.getByText("No recent images in Downloads")).toBeVisible();
  await action("Back to attach menu").click();
  await page.evaluate(() => {
    const engine = (
      globalThis as unknown as { __mockEngine: { setDownloads(files: Record<string, string>): void } }
    ).__mockEngine;
    const png = document.createElement("canvas").toDataURL().split(",")[1]!;
    engine.setDownloads(
      Object.fromEntries(Array.from({ length: 18 }, (_, index) => [`photo-${index}.png`, png])),
    );
  });
  await action("Recent images").click();
  await expect(action("Attach photo-0.png")).toBeEnabled();
  await action("Attach photo-0.png").press("Enter");
  await expect(action("Attached photo-0.png")).toBeFocused();
  await action("Attach photo-17.png").scrollIntoViewIfNeeded();
  await action("Attach photo-17.png").click();
  await expect(menu.getByText("2 attached")).toBeVisible();
  await action("Done").click();
  await expect(menu).toBeHidden();
  for (const name of ["photo-0.png", "photo-17.png"]) {
    await expect(page.getByRole("button", { name: `Remove ${name}` })).toBeVisible();
  }
  await button.click();
  await expect(action("Recent images")).toBeVisible();
});

test("queues a message while the turn runs and stops the turn", async ({ page }) => {
  await composer(page).fill("Hello from e2e");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const main = page.locator("main");
  await expect(main.getByRole("region", { name: "Approval needed" })).toContainText("edit src/app.ts");
  const stop = page.getByRole("button", { name: "Stop turn" });
  await expect(stop).toBeVisible();

  await composer(page).fill("Then run the tests");
  await expect(stop).toHaveCount(0);
  await page.getByRole("button", { name: "Queue message" }).click();
  await expect.poll(() => draftOf(composer(page))).toBe("");
  await expect(main.getByText("Then run the tests")).toBeVisible();

  await stop.click();
  await expect(page.getByRole("button", { name: "Stop turn" })).toHaveCount(0);
});

async function queueScreenshot(page: Page) {
  const png = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 512;
    const context = canvas.getContext("2d")!;
    const image = context.createImageData(512, 512);
    for (let offset = 0; offset < image.data.length; offset += 16384) {
      crypto.getRandomValues(image.data.subarray(offset, offset + 16384));
    }
    context.putImageData(image, 0, 0);
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  expect(png.length).toBeGreaterThan(1024 * 1024);
  await page.locator('input[type="file"]').setInputFiles({
    name: "screenshot.png",
    mimeType: "image/png",
    buffer: Buffer.from(png, "base64"),
  });
  await expect(page.getByRole("img", { name: "screenshot.png" })).toBeVisible();
  await page.getByRole("button", { name: "Queue message" }).click();
}

function storedScreenshotQueue(page: Page) {
  return page.evaluate(async () => {
    const read = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const database = await read(indexedDB.open("rustcode-queue"));
    try {
      const store = database.transaction("contents").objectStore("contents");
      const [queue, edits] = await Promise.all([
        read(store.get("rustcode.queues")),
        read(store.get("rustcode.queuedEdits")),
      ]);
      const id = "mock-quiet-1";
      return {
        text: queue?.threads[id]?.[0]?.text,
        edit: new Map<string, { text: string }>(edits).get(id)?.text,
        held: queue?.heldThreads?.includes(id),
      };
    } finally {
      database.close();
    }
  });
}

test("keeps a queued screenshot and its edit across reloads", async ({ page }) => {
  test.slow();
  const title = "Bump the bun lockfile";
  const text = "Inspect the screenshot";
  const edited = "Inspect the error in the screenshot";
  await openThread(page, title);
  await send(page, "Keep working while I queue a screenshot");
  await composer(page).fill(text);
  await queueScreenshot(page);
  await expect(page.getByRole("button", { name: "Actions for message 1 of 1, queued" })).toBeVisible();
  const queued = page.getByRole("group", { name: /^Held message/ });
  const image = queued.getByRole("img", { name: "screenshot.png" });
  await page.getByRole("button", { name: "Stop turn" }).click();
  await expect(image).toBeVisible();
  const preview = await image.getAttribute("src");
  await expect.poll(() => storedScreenshotQueue(page)).toEqual({ text, edit: undefined, held: true });

  await page.reload();
  await openThread(page, title);
  await expect(image).toBeVisible();
  expect((await image.getAttribute("src")) === preview).toBe(true);
  await queued.getByRole("button", { name: /^Actions for message/ }).press("Enter");
  await page.getByRole("menuitem", { name: "Edit in the composer" }).press("Enter");
  await expect.poll(() => draftOf(composer(page))).toBe(text);
  await composer(page).fill(edited);
  await expect.poll(() => storedScreenshotQueue(page)).toEqual({ text, edit: edited, held: true });
  await page.reload();
  await openThread(page, title);
  await expect.poll(() => draftOf(composer(page))).toBe(edited);
  await expect(page.getByRole("button", { name: "Remove screenshot.png" })).toBeVisible();
  await page.getByRole("button", { name: "Save the queued message" }).click();
  await expect(queued.getByText(edited)).toBeVisible();
  await expect.poll(() => storedScreenshotQueue(page)).toEqual({ text: edited, edit: undefined, held: true });

  await page.reload();
  await openThread(page, title);
  await expect(queued.getByText(edited)).toBeVisible();
  await expect(image).toBeVisible();
  expect((await image.getAttribute("src")) === preview).toBe(true);
  await page.getByRole("button", { name: /^Resume/ }).click();
  await expect(queued).toHaveCount(0);
  await expect(
    page.getByRole("log", { name: title }).getByRole("img", { name: "screenshot.png" }),
  ).toBeVisible();
  const composerImage = page
    .getByRole("region", { name: "Message input" })
    .getByRole("img", { name: "screenshot.png" });
  await expect.poll(() => composerImage.count()).toBe(0);
});

test.describe("legacy queue", () => {
  test.use({
    storageState: async ({ baseURL }, use) => {
      if (!baseURL) throw new Error("Queue migration needs the app origin");
      const queue = {
        threads: {
          "mock-quiet-1": [
            { id: "legacy", text: "A saved message", kind: "user", created_at: 1 },
            { id: "second", text: "Another waiting message", kind: "user", created_at: 2 },
          ],
        },
        heldThreads: ["mock-quiet-1"],
        acked: [],
      };
      await use({
        cookies: [],
        origins: [
          {
            origin: new URL(baseURL).origin,
            localStorage: [{ name: "rustcode.queues", value: JSON.stringify(queue) }],
          },
        ],
      });
    },
  });

  test("migrates a held queue saved by an older app", async ({ page }) => {
    const title = "Bump the bun lockfile";
    await expect(composer(page)).toBeVisible();
    await openThread(page, title);
    const queued = page.getByRole("group", { name: /^Held message/ });
    await expect(queued.getByText("A saved message")).toBeVisible();
    const first = queued.filter({ hasText: "A saved message" });
    await expect(first.getByRole("button", { name: "Actions for message 1 of 2, held" })).toBeVisible();
    await first.getByRole("button", { name: /^Actions for message/ }).press("Enter");
    await page.getByRole("menuitem", { name: "Move down" }).press("Enter");
    await expect(first.getByRole("button", { name: "Actions for message 2 of 2, held" })).toBeFocused();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "Edit in the composer" }).press("Enter");
    await composer(page).fill("An edited saved message");
    await page.getByRole("button", { name: "Save the queued message" }).click();
    await expect.poll(() => page.evaluate(() => localStorage.getItem("rustcode.queues"))).toBeNull();
    await page.reload();
    await openThread(page, title);
    await expect(queued.getByText("An edited saved message")).toBeVisible();
  });
});

test("always allows an edit from the Grant menu", async ({ page }) => {
  await composer(page).fill("Hello from e2e");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const main = page.locator("main");
  await expect(main.getByRole("region", { name: "Approval needed" })).toContainText("edit src/app.ts");

  await main.getByRole("button", { name: "More options" }).click();
  await page
    .getByRole("menu", { name: "More options" })
    .getByRole("menuitem", { name: /^Always allow/ })
    .click();
  await expect(main.getByRole("button", { name: /^Allow once(?:\s+⏎)?$/ })).toHaveCount(0);
  await expect(main.getByText("Done. I updated the greeting in src/app.ts")).toBeVisible();
});

test("declines an edit and the agent does not make it", async ({ page }) => {
  await composer(page).fill("Hello from e2e");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const main = page.locator("main");
  await expect(main.getByRole("region", { name: "Approval needed" })).toContainText("edit src/app.ts");

  await main.getByRole("button", { name: /^Deny/ }).click();
  await expect(main.getByRole("region", { name: "Answer sent" })).toContainText("Denied edit src/app.ts");
  await expect(main.getByRole("button", { name: /^Allow once(?:\s+⏎)?$/ })).toHaveCount(0);
});

test("focuses the field from anywhere on the card's background", async ({ page }) => {
  await composer(page).fill("Draft");
  await page.locator("main").click({ position: { x: 5, y: 5 } });
  await expect(composer(page)).not.toBeFocused();

  const tray = page.locator("[data-rc-composer] .rc-composer-tray");
  const box = await tray.boundingBox();
  if (!box) throw new Error("the composer tray is not laid out");
  await tray.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect(composer(page)).toBeFocused();

  await page.locator("main").click({ position: { x: 5, y: 5 } });
  await page.getByRole("button", { name: "Attach and more" }).click();
  await expect(page.getByRole("menu", { name: "Attach and more" })).toBeVisible();
  await expect(composer(page)).not.toBeFocused();
});

test("formats Markdown as it is typed and keeps the draft's source", async ({ page }) => {
  const field = composer(page);
  await expect(field).toHaveAttribute("contenteditable", "true");
  await field.pressSequentially("# Plan for **today**");
  await field.press("Shift+Enter");
  await field.pressSequentially("- [ ] first");
  await field.press("Enter");
  await field.pressSequentially("second");
  await expect.poll(() => draftOf(field)).toBe("# Plan for **today**\n- [ ] first\n- [ ] second");
  await expect(field.locator(".rc-md-h1")).toHaveText("Plan for today");
  await field.getByRole("checkbox").first().click();
  await expect.poll(() => draftOf(field)).toBe("# Plan for **today**\n- [x] first\n- [ ] second");
});

test("reveals inline markers only inside the span or across a selection", async ({ page }) => {
  const field = composer(page);
  await expect(field).toHaveAttribute("contenteditable", "true");
  await field.pressSequentially("Review **bold**");
  const markers = field.locator(".rc-md-marker");
  await expect(markers).toHaveCount(0);
  await field.press("ArrowLeft");
  await expect(markers).toHaveCount(2);
  await field.press("End");
  await expect(markers).toHaveCount(0);
  await field.press("Shift+ArrowLeft");
  await expect(markers).toHaveCount(2);
  await expect.poll(() => draftOf(field)).toBe("Review **bold**");
});

test("moves Home and End outside hidden Markdown markers", async ({ page }) => {
  const field = composer(page);
  await expect(field).toHaveAttribute("contenteditable", "true");
  await field.pressSequentially("`code` and **bold**");
  await field.press("Home");
  await field.press("X");
  await field.press("End");
  await field.press("Y");
  await expect.poll(() => draftOf(field)).toBe("X`code` and **bold**Y");
});

function pasteText(page: Page, text: string) {
  return page.evaluate((text) => {
    const editor = document.activeElement;
    if (!editor) throw new Error("No focused field to paste into");
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, text);
}

function pasteScreenshot(page: Page, name: string, itemsOnly = false) {
  return page.evaluate(
    async ({ name, itemsOnly }) => {
      const editor = document.activeElement;
      if (!editor) throw new Error("No focused field to paste into");
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 32;
      const blob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((value) => resolve(value!), "image/png"),
      );
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([blob], name, { type: "image/png" }));
      if (itemsOnly) Object.defineProperty(clipboardData, "files", { value: [] });
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    },
    { name, itemsOnly },
  );
}

test("sends a screenshot exposed only as a clipboard item from the question field", async ({ page }) => {
  await send(page, "question");
  const log = page.getByRole("main").getByRole("log");
  const answer = page.locator("[data-composer-question]").getByRole("textbox", { name: "Your own answer" });
  await expect(log.getByRole("textbox", { name: "Your own answer" })).toHaveCount(0);
  await answer.click();
  await pasteScreenshot(page, "example.png", true);
  await expect(page.getByRole("button", { name: "Remove example.png" })).toBeVisible();
  await answer.press("Enter");
  await expect(answer).toHaveCount(0);
  await expect(log).toContainText("example.png");
});

const LONG_PASTE = Array.from({ length: 40 }, (_, i) => `pasted line ${i}`).join("\n");

test("sends a long paste from its chip on Enter", async ({ page }) => {
  const field = composer(page);
  await field.click();
  await pasteText(page, LONG_PASTE);
  const chip = page.getByRole("button", { name: /^Remove Pasted text/ });
  await expect(chip).toBeVisible();
  await expect.poll(() => draftOf(field)).toBe("");

  await field.press("Enter");
  await expect(chip).toHaveCount(0);
  await expect.poll(() => draftOf(field)).toBe("");
  await expect(page.locator("main")).toContainText("pasted line 39");
});

test("sends a pasted image on Enter", async ({ page }) => {
  const field = composer(page);
  await field.click();
  await pasteScreenshot(page, "pasted-shot.png");
  const remove = page.getByRole("button", { name: /^Remove pasted-shot\.png/ });
  await expect(remove).toBeVisible();

  await field.press("Enter");
  await expect(remove).toHaveCount(0);
  await expect(page.locator("main").getByRole("img", { name: "pasted-shot.png" })).toBeVisible();
});

test("a held Enter after a paste adds no line beneath the chip", async ({ page }) => {
  const field = composer(page);
  await field.click();
  await pasteText(page, LONG_PASTE);
  const chip = page.getByRole("button", { name: /^Remove Pasted text/ });
  await expect(chip).toBeVisible();

  await field.evaluate((el) => {
    for (let i = 0; i < 3; i++) {
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          bubbles: true,
          cancelable: true,
          repeat: true,
        }),
      );
    }
  });
  await expect.poll(() => draftOf(field)).toBe("");
  await expect(chip).toBeVisible();
});

test("Escape closes Usage before clearing the idle draft and attachments", async ({ page }) => {
  const field = composer(page);
  await expect(field).toHaveAttribute("contenteditable", "true");
  await field.pressSequentially("First sentence. Second sentence.");
  await page.keyboard.press("Meta+u");
  await expect(page.getByRole("heading", { name: "Usage", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Search settings" }).focus();
  await page.keyboard.press("Escape");
  await expect(field).toBeVisible();
  await expect.poll(() => draftOf(field)).toBe("First sentence. Second sentence.");
  await pasteScreenshot(page, "idle.png");
  const remove = page.getByRole("button", { name: /^Remove idle\.png/ });
  await expect(remove).toBeVisible();
  await field.press("Escape");
  await expect.poll(() => draftOf(field)).toBe("");
  await expect(remove).toHaveCount(0);
});

test("dismissing a failed turn leaves recovery available for the next identical failure", async ({
  page,
}) => {
  await openThread(page, "Fix the composer focus ring");
  const banner = page.getByRole("alert").filter({ hasText: "The mock failed this turn" });
  await send(page, "first fail this turn");
  await banner.getByRole("button", { name: "Details" }).click();
  await banner.getByRole("button", { name: "Dismiss" }).click();
  await expect(banner).toHaveCount(0);
  await send(page, "second fail this turn");
  await expect(banner.getByRole("button", { name: "Try again" })).toBeVisible();
});

for (const width of [640, 980, 981]) {
  test(`two Escapes stop a turn at ${width}px`, async ({ page }) => {
    await page.goto("/?view=desktop");
    await openThread(page, "Fix the composer focus ring");
    await page.setViewportSize({ width, height: 760 });
    await send(page, "keep working");
    const call = page.getByRole("log").getByRole("button", { name: /In progress.*Keep the turn running/ });
    await expect(call).toBeVisible();
    await composer(page).pressSequentially("Follow up");
    await pasteScreenshot(page, "working.png");
    const remove = page.getByRole("button", { name: /^Remove working\.png/ });
    await expect(remove).toBeVisible();
    await composer(page).press("Escape");
    await expect(page.getByText("again to stop", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Queue message" })).toBeVisible();
    await composer(page).press("Escape");
    await expect(page.getByText("Stopped by you", { exact: true }).last()).toBeVisible();
    await expect.poll(() => draftOf(composer(page))).toBe("Follow up");
    await expect(remove).toBeVisible();
    await expect(page.getByText("1 check failed")).toHaveCount(0);
  });
}
