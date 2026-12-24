import { expect, test } from "bun:test";
import { dropSlot, folderGap, folderGhost, groupEdge, sectionDrop } from "./sidebarDrop";

test("the leading edge of an expanded folder crosses a neighbor without crossing its own contents", () => {
  const rows = [
    { top: 0, height: 32, index: 0 },
    { top: 400, height: 32, index: 1 },
    { top: 480, height: 32, index: 2 },
  ];
  expect(dropSlot(rows, groupEdge(40, 356, 21), 40, true)).toEqual({ index: 2, edge: 432 });
  expect(dropSlot(rows, groupEdge(40, 356, -25), 40)).toEqual({ index: 0, edge: 0 });
});

test("a visible slot keeps its full-list index even after scrolling", () => {
  const rows = [
    { top: 200, height: 36, index: 7 },
    { top: 238, height: 36, index: 8 },
  ];
  expect(dropSlot(rows, 237, 0)).toEqual({ index: 8, edge: 238 });
  expect(dropSlot(rows, 270, 0)).toEqual({ index: 9, edge: 274 });
  expect(dropSlot([], 50, 75)).toEqual({ index: 0, edge: 75 });
});

test("direct drops use section order or the matching action, leaving working and snoozed alone", () => {
  expect(sectionDrop("threads", "pinned", false)).toBe("pinned");
  expect(sectionDrop("pinned:folder-a", "threads", true)).toBe("drop-active");
  expect(sectionDrop("snoozed", "pinned", true)).toBe("drop-pin");
  expect(sectionDrop("threads:folder-a", "settled", false)).toBe("drop-settled");
  for (const section of ["snoozed", "working", "threads"])
    expect(sectionDrop("threads:folder-a", section, false)).toBeUndefined();
});

test("the carried row fits the projected folder gap from either direction", () => {
  const last = { top: 138, height: 36, index: 1 };
  const rows = [{ top: 100, height: 36, index: 0 }, last];
  const between = dropSlot(rows, 140, 0);
  const append = dropSlot(rows, 170, 0);
  expect(folderGap(between, last, 220, 36, 2)).toEqual({ top: 138, start: 0, end: -38 });
  expect(folderGap(append, last, 220, 36, 2)).toEqual({ top: 176, start: 0, end: -38 });
  expect(folderGap(between, last, 0, 54, 2)).toEqual({ top: 82, start: -56, end: 0 });
  expect(folderGap(append, last, 0, 54, 2)).toEqual({ top: 120, start: -56, end: 0 });
});

test("the folder ghost stays by the pointer inside the row width and flips above a low target", () => {
  const row = { left: 12, right: 266, top: 128, bottom: 160 };
  expect(folderGhost(62, row, 176, 24, 500)).toEqual({ x: 70, y: 166 });
  expect(folderGhost(260, row, 176, 24, 190)).toEqual({ x: 90, y: 166 });
  expect(folderGhost(260, row, 176, 24, 189)).toEqual({ x: 90, y: 98 });
});

for (const height of [36, 78]) {
  test(`a ${height}px row fits before the first and after the last peer in either direction`, () => {
    const first = { top: 200, height, index: 0 };
    const last = { top: 202 + height, height, index: 1 };
    const rows = [first, last];
    const start = dropSlot(rows, first.top + height / 2, 0);
    const end = dropSlot(rows, last.top + height / 2 + 1, 0);
    expect(start.index).toBe(0);
    expect(end.index).toBe(2);
    const room = height + 2;
    for (const source of [0, 500]) {
      const shift = source === 0 ? room : 0;
      expect(folderGap(start, last, source, height, 2).top).toBe(first.top - shift);
      expect(folderGap(end, last, source, height, 2).top).toBe(last.top + room - shift);
    }
  });
}
