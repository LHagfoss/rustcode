/**
 * `bun scripts/ui-shots.ts capture <url> <dir>` photographs fixed views of the
 * mock build served at `<url>` (light and dark) into `<dir>/<view>.png`.
 * `bun scripts/ui-shots.ts compare <before> <after>` prints the
 * workflow summary for the views whose pictures differ and deletes the pictures that did not
 * change so only the pairs worth publishing are left. CI runs both on UI pull requests
 * (`.github/workflows/ui-screenshots.yml`), the base build as "before".
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { changedShots, countDiffering, summaryFor, TOLERANCE } from "./uiShots";

const CHROME_PATHS = [
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

function chromePath(): string | undefined {
  return process.env.E2E_CHROME || CHROME_PATHS.find((path) => existsSync(path));
}

/** A view; `query` is added to the page's URL, as `?platform=windows` for Windows' own chrome. */
type View = { name: string; title: string; query?: string; open: (page: Page) => Promise<void> };

async function openThread(page: Page) {
  await page.locator("aside").getByText("Bump the bun lockfile").click();
  await page.clock.runFor(2_000);
  await page.locator("main").getByText("Worked for 9s").waitFor();
}

const VIEWS: View[] = [
  { name: "home", title: "New thread", open: async () => {} },
  { name: "thread", title: "Thread", open: openThread },
  {
    name: "model-picker",
    title: "Model picker",
    open: async (page) => {
      await page.getByRole("button", { name: "Model", exact: true }).click();
      await page.clock.runFor(1_000);
    },
  },
  {
    name: "thread-panel-windows",
    title: "Thread with its panel, Windows",
    query: "?platform=windows",
    open: async (page) => {
      await openThread(page);
      const toggle = page.locator("main header").getByRole("button", { name: "Thread info", exact: true });
      if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
      await page.clock.runFor(1_000);
      await page.getByRole("tablist", { name: "Side panel views" }).waitFor();
    },
  },
  {
    name: "reply-images",
    title: "Images in a reply",
    open: async (page) => {
      await page
        .locator("aside")
        .getByRole("button", { name: /^Review agent screenshots/ })
        .click();
      await page.clock.runFor(2_000);
      await page.locator("main").getByRole("img", { name: "Temp screenshot", exact: true }).waitFor();
    },
  },
  {
    name: "palette",
    title: "Command palette",
    open: async (page) => {
      await page.getByRole("button", { name: "Search threads", exact: true }).click();
      await page.clock.runFor(1_000);
      await page.getByLabel("Search threads and actions").waitFor();
    },
  },
  {
    name: "settings",
    title: "Settings",
    open: async (page) => {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.clock.runFor(1_000);
      await page.getByRole("navigation", { name: "Settings sections" }).waitFor();
    },
  },
];

/**
 * Moves the pointer off the row a view last clicked: a hover card waits there, and whether the
 * clock reaches its delay decides if the picture shows the view or the card.
 */
async function restPointer(page: Page): Promise<void> {
  await page.mouse.move(1, 1);
}

const SCHEMES = ["dark", "light"] as const;
type ColorScheme = (typeof SCHEMES)[number];
/** One instant and one random sequence for every run, so only a UI change moves a pixel. */
const FIXED_TIME = new Date("2026-01-15T12:00:00Z");

function concurrencyLimit(taskCount: number): number {
  const parsed = Number.parseInt(process.env.UI_SHOTS_CONCURRENCY ?? "", 10);
  const requested = Number.isFinite(parsed) && parsed > 0 ? parsed : 4;
  return Math.min(requested, Math.max(1, taskCount));
}

async function captureView(
  browser: Browser,
  url: string,
  dir: string,
  view: View,
  colorScheme: ColorScheme,
): Promise<boolean> {
  const context = await browser.newContext({
    viewport: { width: 1512, height: 945 },
    deviceScaleFactor: 1,
    colorScheme,
    reducedMotion: "reduce",
  });
  await context.addInitScript(() => {
    let seed = 42;
    Math.random = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
  });
  const page = await context.newPage();
  await page.clock.install({ time: FIXED_TIME });
  try {
    await page.goto(`${url.replace(/\/$/, "")}/${view.query ?? ""}`);
    await page.clock.runFor(5_000);
    await page.getByRole("textbox", { name: "Message" }).waitFor({ timeout: 20_000 });
    await view.open(page);
    await page.clock.runFor(5_000);
    await restPointer(page);
    await page.clock.runFor(1_000);
    await page.screenshot({
      path: join(dir, `${view.name}-${colorScheme}.png`),
      animations: "disabled",
    });
    return true;
  } catch (error) {
    console.error(`${view.name}-${colorScheme}: ${(error as Error).message.split("\n")[0]}`);
    return false;
  } finally {
    await context.close();
  }
}

async function capture(url: string, dir: string) {
  mkdirSync(dir, { recursive: true });
  const browser = await chromium.launch({ executablePath: chromePath() });
  const tasks = SCHEMES.flatMap((colorScheme) => VIEWS.map((view) => ({ colorScheme, view })));
  let nextIndex = 0;
  let failed = 0;
  try {
    const workers = Array.from({ length: concurrencyLimit(tasks.length) }, async () => {
      while (nextIndex < tasks.length) {
        const task = tasks[nextIndex++];
        if (!task) break;
        const ok = await captureView(browser, url, dir, task.view, task.colorScheme);
        if (!ok) failed += 1;
      }
    });
    await Promise.all(workers);
  } finally {
    await browser.close();
  }
  console.log(`captured ${tasks.length - failed} views in ${dir}`);
}

/** Decodes both PNGs in Chrome and counts the pixels that moved past `TOLERANCE`. */
async function pixelCounter(page: Page) {
  await page.addScriptTag({ content: `window.countDiffering = ${countDiffering.toString()};` });
  return (a: Buffer, b: Buffer) =>
    page.evaluate(
      async ({ a, b, tolerance }) => {
        const pixels = async (base64: string) => {
          const blob = await (await fetch(`data:image/png;base64,${base64}`)).blob();
          const bitmap = await createImageBitmap(blob);
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
          const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
          context.drawImage(bitmap, 0, 0);
          return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
        };
        const count = (window as unknown as { countDiffering: typeof countDiffering }).countDiffering;
        return count(await pixels(a), await pixels(b), tolerance);
      },
      { a: a.toString("base64"), b: b.toString("base64"), tolerance: TOLERANCE },
    );
}

function shots(dir: string): Map<string, Buffer> {
  if (!existsSync(dir)) return new Map();
  return new Map(
    readdirSync(dir)
      .filter((file) => file.endsWith(".png"))
      .sort()
      .map((file) => [file, readFileSync(join(dir, file))]),
  );
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "capture" && rest.length === 2) {
    await capture(rest[0] as string, rest[1] as string);
  } else if (command === "compare" && rest.length === 2) {
    const before = shots(rest[0] as string);
    const after = shots(rest[1] as string);
    const total = new Set([...before.keys(), ...after.keys()]).size;
    const browser = await chromium.launch({ executablePath: chromePath() });
    const page = await browser.newPage();
    const changed = await changedShots(before, after, await pixelCounter(page));
    await browser.close();
    for (const [dir, pictures] of [
      [rest[0], before],
      [rest[1], after],
    ] as const) {
      for (const file of pictures.keys()) {
        if (!changed.includes(file)) rmSync(join(dir as string, file));
      }
    }
    process.stdout.write(summaryFor(changed, total));
  } else {
    console.error("usage: ui-shots.ts capture <url> <dir> | compare <before-dir> <after-dir>");
    process.exit(2);
  }
}
