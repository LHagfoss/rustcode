import { expect, test } from "bun:test";
import { fillWidgetGrid } from "./fillWidgetGrid";
import type { WidgetSlot } from "./widgetLayout";

test("fills adjacent gaps while preserving a full-width card and the row count", () => {
  const layout: WidgetSlot[] = [
    { id: "threads", w: 1, h: 2 },
    { id: "activity", w: 2, h: 1 },
    { id: "today", w: 4, h: 1 },
  ];
  expect(fillWidgetGrid(layout, 4)).toEqual({
    rows: 3,
    cards: [
      { id: "threads", row: 0, column: 0, w: 1, h: 2 },
      { id: "activity", row: 0, column: 1, w: 3, h: 2 },
      { id: "today", row: 2, column: 0, w: 4, h: 1 },
    ],
  });
  expect(fillWidgetGrid(layout, 2).cards[2]).toMatchObject({ column: 0, w: 2 });
});
