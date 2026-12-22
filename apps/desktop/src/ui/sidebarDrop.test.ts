import { expect, test } from "bun:test";
import { dropSlot, groupEdge, sectionDrop } from "./sidebarDrop";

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
