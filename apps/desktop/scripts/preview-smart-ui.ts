import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { buildPage, pageTheme } from "../src/smartui/page";

const [, , file, mode = "dark"] = process.argv;
if (!file || (mode !== "dark" && mode !== "light")) {
  throw new Error("Usage: bun scripts/preview-smart-ui.ts page.html [light|dark]");
}

const source = await Bun.file(file).text();
const css = await Bun.file(join(import.meta.dir, "../src/index.css")).text();
const chart = await Bun.file(join(import.meta.dir, "../node_modules/chart.js/dist/chart.umd.min.js")).text();
const output = await mkdtemp(join(tmpdir(), "smart-ui-"));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const width of [360, 728]) {
    const page = await browser.newPage({
      viewport: { width, height: 800 },
      colorScheme: mode,
      offline: true,
    });
    await page.route("**/*", (route) => route.abort());
    page.on("pageerror", (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    await page.setContent(
      `<!doctype html><html data-theme="${mode}"><style>${css}</style><body style="margin:0;background:var(--rc-bg)"><iframe sandbox="allow-scripts" style="display:block;width:100%;border:0"></iframe></body></html>`,
    );
    const tokens = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      return Object.fromEntries(
        Array.from(style)
          .filter((key) => key.startsWith("--rc-"))
          .map((key) => [key, style.getPropertyValue(key).trim()]),
      );
    });
    const theme = pageTheme(mode, (key) => tokens[key] ?? "");
    const html = buildPage(source, "preview", theme, chart);
    await page.locator("iframe").evaluate((frame: HTMLIFrameElement, html) => {
      window.addEventListener("message", ({ source, data }) => {
        if (source === frame.contentWindow && data?.rc === "preview" && data.type === "size") {
          frame.height = String(Math.min(4096, Math.max(1, data.height)));
        }
      });
      frame.srcdoc = html;
    }, html);
    const frame = page.locator("iframe[height]");
    await frame.waitFor({ timeout: 5000 });
    const path = join(output, `${mode}-${width}.png`);
    await frame.screenshot({ path, animations: "disabled", timeout: 5000 });
    console.log(path);
    await page.close();
  }
} finally {
  await browser.close();
}
