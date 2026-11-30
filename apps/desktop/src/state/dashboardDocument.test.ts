import { expect, test } from "bun:test";
import { dashboardDocument, parseDashboardDocument } from "./dashboardDocument";
import { DEFAULT_LAYOUT, parseLayout } from "./widgetLayout";

test("round trips built-ins, stacks, and text cards through storage and fenced agent replies", () => {
  const cards = [
    { id: "activity", w: 2, h: 2, stack: ["spend"] },
    { id: "note-focus", w: 2, h: 1, note: { title: "Focus", text: "First\nSecond" } },
  ];
  const layout = parseLayout(JSON.stringify(cards));
  expect<unknown>(layout).toEqual(cards);
  expect<unknown>(parseDashboardDocument(`\`\`\`json\n${dashboardDocument(layout)}\n\`\`\``)).toEqual(cards);
});

test("an import rejects changes that would be silently normalized in stored layouts", () => {
  const card = DEFAULT_LAYOUT[0];
  for (const cards of [
    [card, card],
    [{ ...card, w: 3 }],
    [{ ...card, stack: ["spend", "spend"] }],
    [{ ...card, note: { title: "Unexpected", text: "" } }],
    [{ id: "note-empty", w: 1, h: 1, note: { title: " ", text: "" } }],
    [{ id: "unknown", w: 1, h: 1 }],
  ]) {
    expect(() => parseDashboardDocument(JSON.stringify({ version: 1, cards }))).toThrow();
  }
  expect<unknown>(parseDashboardDocument(dashboardDocument([]))).toEqual([]);
});
