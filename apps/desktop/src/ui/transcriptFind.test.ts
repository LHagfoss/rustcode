import { describe, expect, test } from "bun:test";
import { findTextMatches, outputExcerpt, searchable, selecting } from "./transcriptFind";

test("selecting a draft leaves live follow active, selecting a reply pauses it", () => {
  const log = {} as HTMLElement;
  const draft = {} as HTMLElement;
  const selection = { isCollapsed: false, containsNode: (node: Node) => node === log } as Selection;
  expect(selecting(draft, selection)).toBe(false);
  expect(selecting(log, selection)).toBe(true);
});

describe("findTextMatches", () => {
  test("finds case-insensitive ASCII matches with exact UTF-16 ranges", () => {
    const raw = "Hello world, hello!";
    const hits = findTextMatches(raw, "HELLO");
    expect(hits).toEqual([
      { start: 0, end: 5 },
      { start: 13, end: 18 },
    ]);
    expect(hits.map((h) => raw.slice(h.start, h.end))).toEqual(["Hello", "hello"]);
  });

  test("matches final sigma after an expanding lowercase character", () => {
    expect(findTextMatches("İ ΟΣ ΟΣΑ", "ος")).toEqual([{ start: 2, end: 4 }]);
  });

  test("maps expanding Unicode case-fold offsets (İ -> i\\u0307) back to original UTF-16 indices", () => {
    const raw = "İstanbul";
    expect(raw.length).toBe(8);
    expect(raw.toLowerCase().length).toBe(9);

    const endHit = findTextMatches(raw, "bul");
    expect(endHit).toEqual([{ start: 5, end: 8 }]);
    expect(raw.slice(endHit[0]!.start, endHit[0]!.end)).toBe("bul");

    const midHit = findTextMatches(raw, "tan");
    expect(midHit).toEqual([{ start: 2, end: 5 }]);
    expect(raw.slice(midHit[0]!.start, midHit[0]!.end)).toBe("tan");

    expect(findTextMatches(raw, "\u0307")).toEqual([{ start: 0, end: 1 }]);
    const dottedHit = findTextMatches(raw, "İ");
    expect(dottedHit).toEqual([{ start: 0, end: 1 }]);
    expect(raw.slice(dottedHit[0]!.start, dottedHit[0]!.end)).toBe("İ");
  });

  test("handles multiple expanding characters and surrogate-pair emoji without overrunning raw.length", () => {
    const raw = "🚀 İzmir & İstanbul";
    const hits = findTextMatches(raw, "bul");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.end).toBeLessThanOrEqual(raw.length);
    expect(raw.slice(hits[0]!.start, hits[0]!.end)).toBe("bul");
  });

  test("returns empty for empty text or query", () => {
    expect(findTextMatches("", "abc")).toEqual([]);
    expect(findTextMatches("abc", "")).toEqual([]);
  });
});

test("find reveals a bounded hit past both preview caps, ignoring terminal colors", () => {
  for (const line of [64, 37]) {
    const output = Array.from({ length: 80 }, (_, i) =>
      i + 1 === line ? `İ${"🚀".repeat(5000)}Search\u001b[31mIndex\u001b[0m warning ${line}` : "pass",
    ).join("\n");
    expect(
      searchable({ kind: "tool", id: "t", title: "bash", status: "completed", output, diffs: [] }),
    ).toContain("SearchIndex");
    const excerpt = outputExcerpt(output, "searchINDEX")!;
    expect(excerpt).toContain(`SearchIndex warning ${line}`);
    expect(excerpt.length).toBeLessThan(240);
    expect(excerpt).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(outputExcerpt(output, "missing")).toBeUndefined();
  }
});
