import { describe, expect, test } from "bun:test";
import { infoCollapsed, isDockedPanel, isFloatingDetails } from "../../state/viewActions";
import {
  activeTodoLabel,
  compactLimitLabel,
  compactThreadStats,
  isCompactNewThread,
} from "./FloatingThreadInfo";

describe("floating vs docked Thread info mode", () => {
  test("Thread info floats on wide windows until explicitly docked", () => {
    expect(isFloatingDetails("details", false, false)).toBe(true);
    expect(isDockedPanel("details", false, false)).toBe(false);

    expect(isFloatingDetails("details", true, false)).toBe(false);
    expect(isDockedPanel("details", true, false)).toBe(true);
  });

  test("narrow windows open Thread info as the modal sheet instead of floating over the chat", () => {
    expect(isFloatingDetails("details", false, true)).toBe(false);
    expect(isDockedPanel("details", false, true)).toBe(true);
  });

  test("other side panel views always open docked and never float", () => {
    for (const kind of ["changes", "pulls", "issues", "preview", "simulator", "peek"] as const) {
      expect(isFloatingDetails(kind, false, false)).toBe(false);
      expect(isDockedPanel(kind, false, false)).toBe(true);
    }
  });

  test("closed panel keeps the peeking floating card on wide windows", () => {
    expect(isFloatingDetails(null, false, false)).toBe(true);
    expect(isDockedPanel(null, false, false)).toBe(false);
    expect(isFloatingDetails(null, true, false)).toBe(true);
    expect(isDockedPanel(null, true, false)).toBe(false);
    expect(isFloatingDetails(null, false, true)).toBe(false);
  });
});

describe("Thread info without room beside the chat", () => {
  const card = { panel: "details", detailsDocked: false, infoFits: false, infoOverlay: false } as const;

  test("folds into its button until it is opened there or has room", () => {
    expect(infoCollapsed(card, false)).toBe(true);
    expect(infoCollapsed({ ...card, infoOverlay: true }, false)).toBe(false);
    expect(infoCollapsed({ ...card, infoFits: true }, false)).toBe(false);
  });

  test("crossing into sheet width folds the card even before the column is measured", () => {
    const wide = { ...card, infoFits: true };
    expect(infoCollapsed(wide, false)).toBe(false);
    expect(infoCollapsed(wide, true)).toBe(true);
    expect(infoCollapsed(card, true)).toBe(true);
    expect(infoCollapsed({ ...card, infoOverlay: true }, true)).toBe(false);
  });

  test("never folds a docked panel or another view", () => {
    expect(infoCollapsed({ ...card, detailsDocked: true }, false)).toBe(false);
    expect(infoCollapsed({ ...card, detailsDocked: true }, true)).toBe(false);
    expect(infoCollapsed({ ...card, panel: "changes" }, false)).toBe(false);
    expect(infoCollapsed({ ...card, panel: null }, false)).toBe(false);
  });
});

describe("compact new-thread card detection", () => {
  test("a fresh thread with no turns, files, plan, delegates or usage shows only the small workspace card", () => {
    expect(
      isCompactNewThread({
        turns: [],
        files: [],
        plan: [],
        delegates: 0,
        usage: undefined,
      }),
    ).toBe(true);
  });

  test("any recorded activity graduates the card to show links and meters", () => {
    const base = { turns: [], files: [], plan: [], delegates: 0, usage: undefined };
    expect(isCompactNewThread({ ...base, delegates: 1 })).toBe(false);
    expect(
      isCompactNewThread({
        ...base,
        usage: { used: 12_000, size: 200_000, estimated: false },
      }),
    ).toBe(false);
    expect(
      isCompactNewThread({
        ...base,
        plan: [{ content: "Ship it", status: "in_progress" }],
      }),
    ).toBe(false);
  });
});

describe("compact thread stats and active to-do label", () => {
  test("builds boxed stat entries for cost, worked duration and tokens, omitting missing pieces", () => {
    expect(
      compactThreadStats({
        totals: { usd: 2.2, estimated: false, workedMs: 522_000, tokens: 288_000 },
        billing: "api",
      }).map(({ label, value }) => [label, value]),
    ).toEqual([
      ["Cost", "$2.20"],
      ["Worked", "8m 42s"],
      ["Tokens", "288k"],
    ]);
    expect(
      compactThreadStats({
        totals: { usd: 1.5, estimated: true, workedMs: 0, tokens: 42_000 },
        billing: "subscription",
      }).map(({ label, value }) => [label, value]),
    ).toEqual([
      ["API value", "~$1.50"],
      ["Tokens", "42k"],
    ]);
    expect(
      compactThreadStats({
        totals: { usd: undefined, estimated: false, workedMs: 0, tokens: undefined },
        billing: "subscription",
      }),
    ).toEqual([]);
  });

  test("picks the in-progress step, then pending, else falls back to To-dos", () => {
    expect(
      activeTodoLabel([
        { content: "Done step", status: "completed" },
        { content: "Working step", status: "in_progress" },
        { content: "Later step", status: "pending" },
      ]),
    ).toBe("Working step");
    expect(
      activeTodoLabel([
        { content: "Done step", status: "completed" },
        { content: "Next step", status: "pending" },
      ]),
    ).toBe("Next step");
    expect(activeTodoLabel([{ content: "Done step", status: "completed" }])).toBe("To-dos");
  });

  test("shortens model-scoped weekly limit labels for the compact card", () => {
    expect(compactLimitLabel("Weekly · Sonnet", "Weekly")).toBe("Sonnet");
    expect(compactLimitLabel("5-hour", "5-hour")).toBe("5-hour");
    expect(compactLimitLabel(undefined, "Weekly")).toBe("Weekly");
  });
});
