/**
 * Every source module is reachable from the app's entry, so code a refactor stops using is
 * deleted with it instead of lingering as a file only its own test imports. A module is
 * reached through a static or dynamic import, an `export … from`, or a worker's
 * `new URL(…, import.meta.url)`, starting at `main.tsx` (what `index.html` loads). Test files and
 * the `*.testkit.ts` helpers they share are not sources.
 */

import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const SRC = import.meta.dir;
const ENTRY = join(SRC, "main.tsx");
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|new\s+URL\s*\(\s*)["']([^"']+)["']/g;
const EXTENSIONS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.(test|testkit)\.tsx?$/.test(name) && !name.endsWith(".d.ts")
      ? [path]
      : [];
  });
}

function resolveSpecifier(from: string, specifier: string): string | undefined {
  const base = specifier.startsWith("/src/")
    ? join(SRC, specifier.slice("/src/".length))
    : specifier.startsWith(".")
      ? resolve(dirname(from), specifier)
      : undefined;
  if (!base) return undefined;
  const clean = base.replace(/\?.*$/, "");
  return EXTENSIONS.map((ext) => clean + ext).find((path) => existsSync(path) && statSync(path).isFile());
}

function reachable(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
      const target = match[1] && resolveSpecifier(file, match[1]);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return seen;
}

test("every source module is reachable from main.tsx", () => {
  const reached = reachable(ENTRY);
  const unreached = sources(SRC)
    .filter((file) => !reached.has(file))
    .map((file) => relative(SRC, file));
  expect(unreached).toEqual([]);
});
