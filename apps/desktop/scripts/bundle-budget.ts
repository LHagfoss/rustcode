import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

export interface BundleBudget {
  maxEntryJsGzipBytes: number;
  maxStartupJsGzipBytes: number;
  maxStartupCssGzipBytes: number;
  forbiddenStartupPatterns: readonly RegExp[];
  requiredLazyChunks: readonly string[];
  maxChunkRawBytes: number;
  oversizedLazyChunks: readonly { prefix: string; maxRawBytes: number }[];
  forbiddenAssetPatterns?: readonly RegExp[];
  uniqueChunkPrefixes?: readonly string[];
}

export interface BundleAssetStat {
  name: string;
  rawBytes: number;
  gzipBytes: number;
  kind: "entry-js" | "preload-js" | "css";
}

export interface BundleReport {
  assets: BundleAssetStat[];
  entryJsGzipBytes: number;
  startupJsGzipBytes: number;
  startupCssGzipBytes: number;
  violations: string[];
}

/**
 * Startup bundle ceilings for `apps/desktop/dist`. Keeps heavy non-startup
 * modules (Settings, SmartUI, LiveBackdrop, CommandPalette, Mermaid, KaTeX,
 * Chart.js, Shiki grammars) out of the first-paint bundle.
 */
export const DEFAULT_BUNDLE_BUDGET: BundleBudget = {
  maxEntryJsGzipBytes: 175 * 1024,
  maxStartupJsGzipBytes: 490 * 1024,
  maxStartupCssGzipBytes: 26 * 1024,
  forbiddenStartupPatterns: [
    /^Settings-/i,
    /^SmartUIView-/i,
    /^LiveBackdrop-/i,
    /^CommandPalette-/i,
    /^IssueReportDialog-/i,
    /^Markdown-/i,
    /^Transcript-/i,
    /^Rows-/i,
    /^RightPanel-/i,
    /^Viz-/i,
    /mermaid/i,
    /katex/i,
    /chart\.umd/i,
    /cytoscape/i,
    /^elk-/i,
  ],
  requiredLazyChunks: [
    "Settings-",
    "SmartUIView-",
    "LiveBackdrop-",
    "CommandPalette-",
    "IssueReportDialog-",
    "Markdown-",
    "Transcript-",
    "RightPanel-",
    "RichField-",
  ],
  maxChunkRawBytes: 800 * 1024,
  oversizedLazyChunks: [{ prefix: "elk-", maxRawBytes: 1500 * 1024 }],
  forbiddenAssetPatterns: [/\.(?:woff|ttf)$/i],
  uniqueChunkPrefixes: ["katex-"],
};

/** Every JS chunk in `assetsDir` above its raw-size ceiling: `maxChunkRawBytes`, or its `oversizedLazyChunks` entry. */
export function oversizedChunks(assetsDir: string, budget: BundleBudget): string[] {
  const violations: string[] = [];
  for (const file of readdirSync(assetsDir)) {
    if (!file.endsWith(".js")) continue;
    const rawBytes = statSync(join(assetsDir, file)).size;
    const ceiling =
      budget.oversizedLazyChunks.find((chunk) => file.startsWith(chunk.prefix))?.maxRawBytes ??
      budget.maxChunkRawBytes;
    if (rawBytes > ceiling) {
      violations.push(
        `Chunk "${file}" is ${formatKiB(rawBytes)} raw, over its ${formatKiB(ceiling)} ceiling`,
      );
    }
  }
  return violations;
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

/** Parse `<script src>`, `<link rel="modulepreload" href>`, and `<link rel="stylesheet" href>` asset filenames. */
export function parseStartupAssets(html: string): {
  entryScripts: string[];
  preloadScripts: string[];
  stylesheets: string[];
} {
  const entryScripts: string[] = [];
  const preloadScripts: string[] = [];
  const stylesheets: string[] = [];

  for (const match of html.matchAll(/<script\b[^>]*\bsrc="\/assets\/([^"]+)"[^>]*>/g)) {
    if (match[1]) entryScripts.push(match[1]);
  }
  for (const match of html.matchAll(
    /<link\b[^>]*\brel="modulepreload"[^>]*\bhref="\/assets\/([^"]+)"[^>]*>/g,
  )) {
    if (match[1]) preloadScripts.push(match[1]);
  }
  for (const match of html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="\/assets\/([^"]+)"[^>]*>/g)) {
    if (match[1]) stylesheets.push(match[1]);
  }

  return { entryScripts, preloadScripts, stylesheets };
}

/** Measure startup asset sizes in `distDir` and report any budget or lazy-split violations. */
export function evaluateBundleBudget(
  distDir: string,
  budget: BundleBudget = DEFAULT_BUNDLE_BUDGET,
): BundleReport {
  const html = readFileSync(join(distDir, "index.html"), "utf8");
  const assetsDir = join(distDir, "assets");
  const allAssetFiles = readdirSync(assetsDir);
  const { entryScripts, preloadScripts, stylesheets } = parseStartupAssets(html);

  const assets: BundleAssetStat[] = [];
  const violations: string[] = [];

  const measure = (name: string, kind: BundleAssetStat["kind"]) => {
    const raw = readFileSync(join(assetsDir, name));
    const gzipBytes = gzipSync(raw, { level: 9 }).length;
    assets.push({ name, rawBytes: raw.length, gzipBytes, kind });
  };

  for (const name of entryScripts) measure(name, "entry-js");
  for (const name of preloadScripts) measure(name, "preload-js");
  for (const name of stylesheets) measure(name, "css");

  const entryJsGzipBytes = assets
    .filter((a) => a.kind === "entry-js")
    .reduce((sum, a) => sum + a.gzipBytes, 0);
  const startupJsGzipBytes = assets
    .filter((a) => a.kind === "entry-js" || a.kind === "preload-js")
    .reduce((sum, a) => sum + a.gzipBytes, 0);
  const startupCssGzipBytes = assets.filter((a) => a.kind === "css").reduce((sum, a) => sum + a.gzipBytes, 0);

  if (entryScripts.length === 0) {
    violations.push("index.html does not reference any entry script under /assets/");
  }
  if (entryJsGzipBytes > budget.maxEntryJsGzipBytes) {
    violations.push(
      `Entry JS gzip ${formatKiB(entryJsGzipBytes)} exceeds budget ${formatKiB(budget.maxEntryJsGzipBytes)}`,
    );
  }
  if (startupJsGzipBytes > budget.maxStartupJsGzipBytes) {
    violations.push(
      `Total startup JS gzip ${formatKiB(startupJsGzipBytes)} exceeds budget ${formatKiB(budget.maxStartupJsGzipBytes)}`,
    );
  }
  if (startupCssGzipBytes > budget.maxStartupCssGzipBytes) {
    violations.push(
      `Startup CSS gzip ${formatKiB(startupCssGzipBytes)} exceeds budget ${formatKiB(budget.maxStartupCssGzipBytes)}`,
    );
  }

  for (const asset of assets) {
    for (const pattern of budget.forbiddenStartupPatterns) {
      if (pattern.test(asset.name)) {
        violations.push(`Lazy-only chunk "${asset.name}" is eagerly loaded in index.html (${asset.kind})`);
      }
    }
  }

  for (const prefix of budget.requiredLazyChunks) {
    const present = allAssetFiles.some((file) => file.startsWith(prefix) && file.endsWith(".js"));
    if (!present) {
      violations.push(
        `Expected separate lazy chunk matching "${prefix}*.js" in dist/assets (module may have been pulled into the entry chunk)`,
      );
    }
  }

  violations.push(...oversizedChunks(assetsDir, budget));

  for (const pattern of budget.forbiddenAssetPatterns ?? []) {
    const matches = allAssetFiles.filter((file) => pattern.test(file));
    if (matches.length > 0) {
      violations.push(
        `Forbidden asset(s) matching ${pattern} emitted in dist/assets: ${matches.slice(0, 5).join(", ")}${matches.length > 5 ? ` (+${matches.length - 5} more)` : ""}`,
      );
    }
  }

  for (const prefix of budget.uniqueChunkPrefixes ?? []) {
    const matches = allAssetFiles.filter((file) => file.startsWith(prefix) && file.endsWith(".js"));
    if (matches.length > 1) {
      violations.push(`Duplicate JS chunks matching "${prefix}*.js" in dist/assets: ${matches.join(", ")}`);
    }
  }

  return {
    assets,
    entryJsGzipBytes,
    startupJsGzipBytes,
    startupCssGzipBytes,
    violations,
  };
}

if (import.meta.main) {
  const distDir = resolve(process.argv[2] ?? join(import.meta.dir, "..", "dist"));
  const report = evaluateBundleBudget(distDir);
  console.log(
    `Startup bundle: entry JS ${formatKiB(report.entryJsGzipBytes)} gzip (limit ${formatKiB(DEFAULT_BUNDLE_BUDGET.maxEntryJsGzipBytes)}), total JS ${formatKiB(report.startupJsGzipBytes)} gzip (limit ${formatKiB(DEFAULT_BUNDLE_BUDGET.maxStartupJsGzipBytes)}), CSS ${formatKiB(report.startupCssGzipBytes)} gzip (limit ${formatKiB(DEFAULT_BUNDLE_BUDGET.maxStartupCssGzipBytes)})`,
  );
  if (report.violations.length > 0) {
    for (const violation of report.violations) {
      console.error(`BUNDLE BUDGET FAILED: ${violation}`);
    }
    process.exit(1);
  }
}
