import { buildPage, pageTheme } from "../src/smartui/page";
import { expect, test } from "./fixtures";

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
  const view = page.frameLocator("iframe");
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
