import type { Page } from "@playwright/test";
import { buildPage, pageTheme } from "../src/smartui/page";
import { expect, send, test } from "./fixtures";

async function openReport(page: Page, html: string) {
  await page.route("/smart-ui-host", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><iframe width="360" height="600" sandbox="allow-scripts allow-forms"></iframe>',
    }),
  );
  await page.goto("/smart-ui-host");
  await page.locator("iframe").evaluate((frame: HTMLIFrameElement, src) => {
    frame.srcdoc = src;
  }, html);
  return page.frameLocator("iframe");
}

test("Smart UI previews edits and sources and scrubs bounded number fields", async ({ page }) => {
  const html = buildPage(
    `<form><p class="rc-rewrite">Keep <del>three</del> <ins>five</ins> builds.</p>
    <label class="rc-field"><span>Builds</span><input type="number" min="1" max="9" step="2" value="5"></label></form>
    <details class="rc-sources"><summary>Sources</summary><ol>
    <li><a href="https://www.example.org/a">A</a></li>
    <li><a href="https://example.org/b">B</a></li>
    <li><a href="https://docs.example.com/">Docs</a></li></ol></details>`,
    "preview",
    pageTheme("dark", () => ""),
  );
  const view = await openReport(page, html);
  await view.getByRole("button", { name: "Preview" }).click();
  await expect(view.locator("del")).toBeHidden();
  await expect(view.locator("ins")).toBeVisible();
  await view.getByRole("button", { name: "Show changes" }).click();
  await expect(view.locator("del")).toBeVisible();

  const input = view.getByRole("spinbutton");
  const box = await view.getByText("Builds", { exact: true }).boundingBox();
  if (!box) throw new Error("Missing number label");
  const x = box.x + 60;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 32, y);
  await expect(input).toHaveValue("9");
  await page.mouse.move(x - 9, y);
  await page.mouse.up();
  await expect(input).toHaveValue("3");
  await input.press("ArrowUp");
  await expect(input).toHaveValue("5");

  const summary = view.locator("summary");
  await expect(summary).toHaveAttribute("data-sites", "example.org · docs.example.com");
  await summary.click();
  await expect(view.getByRole("link")).toHaveCount(3);
  await expect(view.getByRole("link").first()).toBeVisible();
});

test("custom reports retain a select arrow, inline prose and one disclosure marker", async ({ page }) => {
  const html = buildPage(
    `<!doctype html><html><head><style>
      select:first-of-type { background: white; padding: 6px; }
      .custom::after { content: "+"; }
    </style></head><body>
      <details><summary class="custom">Total <b>42</b> checks</summary>Passed</details>
      <details><summary>More</summary>Ready</details>
      <select><option>All</option><option>Done</option></select>
      <select aria-label="Native" style="appearance:auto"><option>All</option></select>
    </body></html>`,
    "preview",
    pageTheme("light", () => ""),
  );
  const view = await openReport(page, html);
  const native = view.getByRole("combobox", { name: "Native" });
  await expect(native).toHaveCSS("background-image", "none");
  const select = view.getByRole("combobox").first();
  await expect(select).not.toHaveCSS("appearance", "none");
  await select.press("ArrowDown");
  await expect(select).toHaveValue("Done");
  await expect(view.locator("html")).toHaveAttribute("data-keyboard-nav", "");
  await select.press("Shift+Tab");
  await expect(view.locator("summary").last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(select).toBeFocused();
  const more = view.locator("summary").last();
  await more.click({ position: { x: 2, y: 8 } });
  await expect(view.getByText("Ready")).toBeVisible();
  const summary = view.locator("summary.custom");
  await expect(summary).toHaveCSS("display", "block");
  await expect.poll(() => summary.evaluate((e) => getComputedStyle(e, "::before").content)).toBe("none");
  await summary.press("Enter");
  await expect(view.getByText("Passed")).toBeVisible();
  expect(
    await view
      .locator("summary")
      .last()
      .evaluate((e) => getComputedStyle(e, "::before").content),
  ).toBe('""');
});

test("padded report folds keep their chevrons inside and align titles with content", async ({ page }) => {
  const paddings = [0, 8, 12, 16];
  const folds = paddings.map(
    (pad) => `<details open style="padding:${pad}px"><summary><b>Checks</b></summary><p>Body</p></details>`,
  );
  const html = buildPage(
    `<!doctype html><html><head><style>details { border: 1px solid; overflow: hidden }</style></head>
    <body>${folds.join("")}</body></html>`,
    "preview",
    pageTheme("dark", (name) => (name === "--rc-text-muted" ? "#aaa" : "")),
  );
  const view = await openReport(page, html);
  await expect(view.locator("details")).toHaveCount(paddings.length);
  const offsets = await view.locator("details").evaluateAll((folds) =>
    folds.map((fold) => {
      const marker = getComputedStyle(fold.querySelector("summary")!, "::before");
      const left = (selector: string) => fold.querySelector(selector)!.getBoundingClientRect().left;
      return {
        marker: marker.content,
        inset: left("summary") - fold.getBoundingClientRect().left,
        gutter: left("b") - left("summary"),
        alignment: left("p") - left("b"),
      };
    }),
  );
  expect(offsets).toEqual(
    paddings.map((pad) => ({ marker: '""', inset: pad + 1, gutter: 18, alignment: 0 })),
  );
});

test("full reports scroll long lines and space bare tables and wrapped controls", async ({ page }) => {
  const html = buildPage(
    `<!doctype html><html><head><style>
      .custom th { padding: 2px; text-align: right }
      .actions { display: flex; gap: 8px }
    </style></head><body>
      <details open><summary>Log</summary><pre tabindex="0">${"x".repeat(90)}</pre></details>
      <table><tr><th>Check</th></tr><tr><td>Drag</td></tr></table>
      <table class="custom"><tr><th>Custom</th></tr></table>
      <fieldset><form style="width:160px"><label>Group <select><option>All</option></select></label>
        <label>Name <input style="width:140px"></label> <button>Save</button></form></fieldset>
      <div class="actions"><button>One</button> <button>Two</button></div>
    </body></html>`,
    "preview",
    pageTheme("dark", (name) => (name === "--rc-border" ? "#333" : "")),
  );
  const view = await openReport(page, html);
  const log = view.locator("pre");
  await expect(log).toHaveCSS("overflow-x", "auto");
  const scroll = await log.evaluate((el) => {
    el.scrollLeft = 30;
    return el.scrollLeft;
  });
  expect(scroll).toBeGreaterThan(0);
  const summary = view.locator("summary");
  await summary.press("Tab");
  await expect(log).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(view.getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(log).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(summary).toBeFocused();
  await expect(view.locator("fieldset")).toHaveCSS("border-top", "1px solid rgb(51, 51, 51)");
  const header = view.locator("th").first();
  await expect(header).toHaveCSS("text-align", "left");
  await expect(header).toHaveCSS("border-bottom-width", "1px");
  await expect(view.locator("td")).toHaveCSS("padding", "5px 8px");
  await expect(view.locator(".custom th")).toHaveCSS("padding", "2px");
  await expect(view.locator(".custom th")).toHaveCSS("text-align", "right");
  const gap = await view.locator("form").evaluate((form) => {
    const [select, input, button] = Array.from(form.querySelectorAll("select,input,button"), (el) =>
      el.getBoundingClientRect(),
    );
    return Math.min(input!.top - select!.bottom, button!.top - input!.bottom);
  });
  expect(gap).toBeGreaterThan(2);
  await expect(view.getByRole("button", { name: "Two" })).toHaveCSS("margin-top", "0px");
});

test("plain report controls follow the theme and actions share only an unobstructed heading", async ({
  page,
}) => {
  const theme = pageTheme("dark", (name) => {
    if (name === "--rc-accent") return "#58a6ff";
    if (name === "--rc-surface") return "#171717";
    return "";
  });
  const html = buildPage(
    `<!doctype html><html><head><title>Reviews</title>
      <style>.custom::after { content: "+"; }</style></head><body><h2>Reviews</h2>
      <button>Review</button><button class="primary">Apply</button><button disabled>Retry</button>
      <a href="#">Learn more</a><input placeholder="Filter"><select><option>All</option></select>
      <button style="border-radius:1px">Custom</button></body></html>`,
    "preview",
    theme,
  );
  await page.addInitScript(() => {
    window.addEventListener("message", (e) => {
      if (e.source === window.frames[0] && e.data?.type === "size") {
        document.documentElement.dataset.heading = String(e.data.heading);
        document.documentElement.dataset.titled = String(e.data.titled);
      }
    });
  });
  const view = await openReport(page, html);
  await expect(page.locator("html")).toHaveAttribute("data-heading", "true");
  await expect(page.locator("html")).toHaveAttribute("data-titled", "true");
  await expect(view.getByRole("button", { name: "Review", exact: true })).toHaveCSS("min-height", "30px");
  await expect(view.getByRole("button", { name: "Apply" })).toHaveCSS(
    "background-color",
    "rgb(88, 166, 255)",
  );
  await expect(view.getByRole("button", { name: "Retry" })).toBeDisabled();
  await expect(view.getByRole("button", { name: "Custom" })).toHaveCSS("border-radius", "1px");
  await expect(view.getByRole("link")).toHaveCSS("color", "rgb(88, 166, 255)");
  await expect(view.getByRole("textbox")).toHaveCSS("min-height", "30px");
  const picker = view.getByRole("combobox");
  await expect(picker).toHaveCSS("background-image", /svg/);
  await expect(picker).toHaveCSS("appearance", "none");
  const border = await picker.evaluate((el) => getComputedStyle(el).borderColor);
  await expect(view.getByRole("textbox")).toHaveCSS("border-color", border);
  await expect(view.getByRole("button", { name: "Review", exact: true })).toHaveCSS("border-color", border);
  await expect(view.getByRole("button", { name: "Retry" })).toHaveCSS("opacity", "0.45");
  await picker.evaluate((el) => {
    el.insertAdjacentHTML(
      "afterend",
      `<select aria-label="Later"><option>All</option></select>
      <section>
        <details><summary class="custom">Changes</summary>Ready</details>
        <select aria-label="Native" style="appearance:auto"><option>All</option></select>
        <label>Search <input></label>
      </section>`,
    );
  });
  const later = view.getByRole("combobox", { name: "Later" });
  await expect(later).toHaveCSS("appearance", "none");
  await expect(later).toHaveCSS("background-image", /svg/);
  await expect(later).toHaveAttribute("data-rc-inline", "");
  await expect(view.getByRole("textbox", { name: "Search" })).toHaveAttribute("data-rc-inline", "");
  await expect(view.getByRole("combobox", { name: "Native" })).toHaveCSS("background-image", "none");
  const summary = view.locator("summary.custom");
  await expect.poll(() => summary.evaluate((e) => getComputedStyle(e, "::before").content)).toBe("none");
  expect(await summary.evaluate((e) => getComputedStyle(e, "::after").content)).toBe('"+"');
  await view.getByRole("heading").evaluate((h) => {
    h.textContent = "Review all changes to the deployment plan and summarize each release";
  });
  await expect(page.locator("html")).toHaveAttribute("data-heading", "false");
  await expect(page.locator("html")).toHaveAttribute("data-titled", "false");
});

test("Tab from More view actions shows a ring on the first report control", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.setItem("rustcode.tabMovesFocus", "1"));
  await expect(page.locator("aside").getByText("Bump the bun lockfile")).toBeVisible();
  await send(page, "show reconnect");
  await page
    .locator("main")
    .getByRole("button", { name: /^Allow once(?:\s+⏎)?$/ })
    .click();
  const report = page.getByRole("group", { name: "Reconnect timing" });
  const summary = report.frameLocator("iframe").locator("summary");
  await expect(page.getByRole("log", { name: "show reconnect" })).toHaveAttribute("aria-busy", "false");
  await expect(summary).toBeVisible();
  await report.getByRole("button", { name: "More view actions" }).press("Tab");
  await expect(summary).toBeFocused();
  await expect(summary).toHaveCSS("outline-style", "solid");
  await summary.click();
  await expect(summary).toHaveCSS("outline-style", "none");
});

test("wide standalone report tables keep the last column reachable", async ({ page }) => {
  const html = buildPage(
    `<!doctype html><html><body>
      <table><tr><th>Report</th><th>Status</th></tr>
        <tr><td>${"x".repeat(90)}</td><td>Done</td></tr></table>
      <table style="display:table"><tr><td>Custom</td></tr></table>
    </body></html>`,
    "preview",
    pageTheme("dark", () => ""),
  );
  const view = await openReport(page, html);
  const table = view.getByRole("table").first();
  await expect(table).toHaveCSS("overflow-x", "auto");
  const end = await table.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
    return {
      moved: el.scrollLeft > 0,
      visible: el.querySelector("th:last-child")!.getBoundingClientRect().right <= el.clientWidth + 1,
      fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    };
  });
  expect(end).toEqual({ moved: true, visible: true, fits: true });
  await expect(view.locator("table").last()).toHaveCSS("display", "table");
});
