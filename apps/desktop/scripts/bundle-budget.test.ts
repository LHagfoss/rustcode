import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BundleBudget, evaluateBundleBudget, parseStartupAssets } from "./bundle-budget";

function withTempDist(html: string, assets: Record<string, string>, run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "rc-bundle-budget-"));
  try {
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "index.html"), html, "utf8");
    for (const [name, content] of Object.entries(assets)) {
      writeFileSync(join(dir, "assets", name), content, "utf8");
    }
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const TEST_BUDGET: BundleBudget = {
  maxEntryJsGzipBytes: 2048,
  maxStartupJsGzipBytes: 4096,
  maxStartupCssGzipBytes: 1024,
  forbiddenStartupPatterns: [/^Settings-/i, /mermaid/i],
  requiredLazyChunks: ["Settings-"],
  maxChunkRawBytes: 1024,
  oversizedLazyChunks: [{ prefix: "elk-", maxRawBytes: 4096 }],
};

describe("bundle-budget", () => {
  test("parses entry scripts, modulepreloads, and stylesheets from index.html", () => {
    const parsed = parseStartupAssets(`
      <script type="module" crossorigin src="/assets/index-abc.js"></script>
      <link rel="modulepreload" crossorigin href="/assets/shared-123.js">
      <link rel="stylesheet" crossorigin href="/assets/index-css.css">
    `);
    expect(parsed.entryScripts).toEqual(["index-abc.js"]);
    expect(parsed.preloadScripts).toEqual(["shared-123.js"]);
    expect(parsed.stylesheets).toEqual(["index-css.css"]);
  });

  test("passes when startup sizes stay within limits and lazy chunks remain split", () => {
    const html = `
      <script type="module" src="/assets/index-1.js"></script>
      <link rel="modulepreload" href="/assets/vendor-1.js">
      <link rel="stylesheet" href="/assets/index-1.css">
    `;
    withTempDist(
      html,
      {
        "index-1.js": "console.log('entry');",
        "vendor-1.js": "export const x = 1;",
        "index-1.css": "body{margin:0}",
        "Settings-1.js": "export const Settings = () => null;",
      },
      (dir) => {
        const report = evaluateBundleBudget(dir, TEST_BUDGET);
        expect(report.violations).toEqual([]);
        expect(report.entryJsGzipBytes).toBeGreaterThan(0);
        expect(report.startupJsGzipBytes).toBeGreaterThanOrEqual(report.entryJsGzipBytes);
      },
    );
  });

  test("flags forbidden eager modulepreloads and missing lazy chunks", () => {
    const html = `
      <script type="module" src="/assets/index-1.js"></script>
      <link rel="modulepreload" href="/assets/mermaid-core-1.js">
      <link rel="stylesheet" href="/assets/index-1.css">
    `;
    withTempDist(
      html,
      {
        "index-1.js": "console.log('entry');",
        "mermaid-core-1.js": "export const m = 1;",
        "index-1.css": "body{margin:0}",
      },
      (dir) => {
        const report = evaluateBundleBudget(dir, TEST_BUDGET);
        expect(report.violations.some((v) => v.includes("mermaid-core-1.js"))).toBe(true);
        expect(report.violations.some((v) => v.includes("Settings-*.js"))).toBe(true);
      },
    );
  });

  test("flags entry JS gzip budget regressions", () => {
    const html = `<script type="module" src="/assets/index-1.js"></script>`;
    withTempDist(
      html,
      {
        "index-1.js": "export function main() { return 'oversized-entry-payload-for-budget-test'; }",
        "Settings-1.js": "export {};",
      },
      (dir) => {
        const report = evaluateBundleBudget(dir, {
          ...TEST_BUDGET,
          maxEntryJsGzipBytes: 20,
        });
        expect(report.violations.some((v) => v.includes("Entry JS gzip"))).toBe(true);
      },
    );
  });

  test("flags a chunk over the raw-size ceiling unless it has its own", () => {
    const html = `<script type="module" src="/assets/index-1.js"></script>`;
    withTempDist(
      html,
      {
        "index-1.js": "console.log('entry');",
        "Settings-1.js": "x".repeat(2048),
        "elk-1.js": "x".repeat(2048),
      },
      (dir) => {
        const report = evaluateBundleBudget(dir, TEST_BUDGET);
        expect(report.violations.filter((v) => v.includes("ceiling"))).toEqual([
          'Chunk "Settings-1.js" is 2.0 KiB raw, over its 1.0 KiB ceiling',
        ]);
      },
    );
  });

  test("flags forbidden asset files and duplicate unique chunks", () => {
    const html = `<script type="module" src="/assets/index-1.js"></script>`;
    withTempDist(
      html,
      {
        "index-1.js": "console.log('entry');",
        "Settings-1.js": "export {};",
        "KaTeX_Main-Regular.woff": "woff",
        "KaTeX_Main-Regular.ttf": "ttf",
        "katex-a.js": "export {};",
        "katex-b.js": "export {};",
      },
      (dir) => {
        const report = evaluateBundleBudget(dir, {
          ...TEST_BUDGET,
          forbiddenAssetPatterns: [/\.(?:woff|ttf)$/i],
          uniqueChunkPrefixes: ["katex-"],
        });
        expect(report.violations.some((v) => v.includes("Forbidden asset(s)"))).toBe(true);
        expect(report.violations.some((v) => v.includes('Duplicate JS chunks matching "katex-*.js"'))).toBe(
          true,
        );
      },
    );
  });
});
