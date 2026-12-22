// What Settings › Statistics's period switch asks for and how it says a number
// changed: one test per rule the page leans on (state/period.ts).

import { describe, expect, test } from "bun:test";
import type { UsageRow } from "../acp/rustcode";
import {
  dailyModelBreakdown,
  dailySeries,
  daysAgo,
  groupUsageRows,
  localDay,
  OTHER_MODEL_KEY,
  previousRows,
  rangeDays,
  sparklinePath,
  sparklineSeries,
  statsRange,
  sumRows,
  threadActivity,
  trend,
  usageDay,
  utcOffsetMinutes,
} from "./period";

const at = new Date("2026-11-10T15:30:00");

const row = (over: Partial<UsageRow> = {}): UsageRow => ({
  harness: "codex",
  model: "gpt-6-luna",
  input: 100,
  output: 10,
  cached: 50,
  cacheWrite: undefined,
  cost: undefined,
  turns: 1,
  turnsWithoutTokens: 0,
  turnsWithoutAnyTokens: 0,
  turnsWithoutInputTokens: 0,
  turnsWithoutOutputTokens: 0,
  turnsWithoutCachedTokens: 0,
  turnsWithoutCacheWriteTokens: 0,
  turnsWithoutCost: 1,
  ...over,
});

describe("a period's days", () => {
  test("today is one day, seven days starts six days back", () => {
    expect(statsRange("today", at)).toEqual({ since: "2026-11-10", previousSince: "2026-11-09", days: 1 });
    expect(statsRange("7d", at)).toEqual({ since: "2026-11-04", previousSince: "2026-10-28", days: 7 });
    expect(statsRange("30d", at)).toEqual({ since: "2026-10-12", previousSince: "2026-09-12", days: 30 });
  });

  test("every day recorded asks for no day and has no period before it", () => {
    expect(statsRange("all", at)).toEqual({ days: 0 });
  });

  test("days follow this computer's clock, as the store groups them with its offset", () => {
    expect(daysAgo(new Date(2026, 0, 1, 0, 30), 0)).toBe("2026-01-01");
    expect(daysAgo(new Date(2026, 0, 1, 0, 30), 1)).toBe("2025-12-31");
    expect(daysAgo(new Date(2025, 11, 31, 23, 30), 0)).toBe("2025-12-31");
    expect(localDay(new Date(2026, 2, 9, 0, 5))).toBe("2026-03-09");
    expect(localDay(new Date(2026, 2, 9, 23, 55).getTime())).toBe("2026-03-09");
    expect(utcOffsetMinutes(new Date(2026, 5, 1))).toBe(-new Date(2026, 5, 1).getTimezoneOffset());
    expect(rangeDays("2026-11-08", 3)).toEqual(["2026-11-08", "2026-11-09", "2026-11-10"]);
    expect(rangeDays(undefined, 30)).toEqual([]);
  });
});

describe("the change against the period before", () => {
  test("up, down and level are read from the two numbers", () => {
    expect(trend(120, 100)).toEqual({ direction: "up", percent: 20 });
    expect(trend(75, 100)).toEqual({ direction: "down", percent: -25 });
    expect(trend(100.2, 100)?.direction).toBe("level");
    expect(trend(0, 0)).toEqual({ direction: "level" });
  });

  test("a period that recorded nothing is up with no percentage", () => {
    expect(trend(3, 0)).toEqual({ direction: "up" });
  });

  test("a number either side never reported has no change", () => {
    expect(trend(undefined, 3)).toBeUndefined();
    expect(trend(3, undefined)).toBeUndefined();
  });
});

describe("the rows of the period before", () => {
  test("a row in both periods is the difference, never negative", () => {
    const before = previousRows(
      [row({ input: 300, output: 30, cost: 2, turns: 3 })],
      [row({ input: 400, output: 40, cost: 2.5, turns: 4 })],
    );
    // The current period reported more than the wider read holds: the store changed between reads.
    expect(before).toEqual([]);
  });

  test("a row only the wider read has belongs to the period before", () => {
    const before = previousRows(
      [row({ harness: "pi", model: "deepseek/flash", input: 500, output: 50, turns: 5 })],
      [],
    );
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ harness: "pi", input: 500, turns: 5 });
  });

  test("an unreported count stays absent through the subtraction", () => {
    const [before] = previousRows(
      [row({ input: undefined, output: 30, cached: undefined, cost: 2, turns: 3 })],
      [row({ input: undefined, output: 10, cached: undefined, cost: 1, turns: 1 })],
    );
    expect(before).toMatchObject({ input: undefined, output: 20, cached: undefined, cost: 1, turns: 2 });
  });

  test("the engine's cost is split between the periods like every other figure", () => {
    const [before] = previousRows(
      [row({ turns: 3, bestCost: 5, reportedCost: 3, estimatedCost: 2, turnsWithoutBestCost: 1, fresh: 90 })],
      [row({ turns: 1, bestCost: 1, reportedCost: 1, turnsWithoutBestCost: 0, fresh: 40 })],
    );
    expect(before).toMatchObject({
      bestCost: 4,
      reportedCost: 2,
      estimatedCost: 2,
      turnsWithoutBestCost: 1,
      fresh: 50,
    });
  });

  test("sumRows adds the counts only a row reported", () => {
    const totals = sumRows([
      row({ input: 100, output: 10, turns: 1 }),
      row({ input: undefined, output: 30, turns: 2, turnsWithoutInputTokens: 2 }),
    ]);
    expect(totals).toMatchObject({ input: 100, output: 40, turns: 3, turnsWithoutInputTokens: 2 });
  });
});

describe("a day at a time", () => {
  const days = ["2026-11-08", "2026-11-09", "2026-11-10"];
  const rows = [
    row({ day: "2026-11-08", input: 100, output: 10, turns: 2 }),
    row({ day: "2026-11-10", input: 50, output: undefined, turns: 1, cost: 0.5 }),
  ];

  test("a day with nothing recorded is still a point, and a gap stays one", () => {
    expect(dailySeries(rows, days)).toEqual([
      { day: "2026-11-08", turns: 2, tokens: 110, cost: undefined },
      { day: "2026-11-09", turns: 0, tokens: undefined, cost: undefined },
      { day: "2026-11-10", turns: 1, tokens: 50, cost: 0.5 },
    ]);
  });

  test("a day's cost holds its estimates, and its tokens leave the cached ones out", () => {
    const worked = row({
      day: "2026-11-09",
      input: 1_000,
      fresh: 100,
      output: 10,
      turns: 2,
      cost: 1,
      bestCost: 3,
      turnsWithoutBestCost: 0,
    });
    expect(dailySeries([worked], ["2026-11-09"])).toEqual([
      { day: "2026-11-09", turns: 2, tokens: 110, cost: 3 },
    ]);
  });

  test("every day recorded uses the days the rows name, oldest first", () => {
    expect(dailySeries(rows, []).map((point) => point.day)).toEqual(["2026-11-08", "2026-11-10"]);
  });

  test("the mock's shape: cost and tokens on a few days, blank on the rest", () => {
    // A month of days, as the mock answers `groupBy=day`: only a handful of days
    // have a row, and one of them reported no cost and no output.
    const days = rangeDays("2026-09-01", 30);
    const rows = [
      row({ day: days[2]!, cost: 0.4, input: 100, output: 10 }),
      row({ day: days[9]!, cost: 1.2, input: 200, output: 20 }),
      row({ day: days[27]!, cost: undefined, input: 300, output: undefined }),
    ];
    const points = dailySeries(rows, days);
    // Two days reported a cost; three reported tokens (the last one only input).
    expect(points.filter((point) => point.cost === undefined)).toHaveLength(28);
    expect(points.filter((point) => point.tokens === undefined)).toHaveLength(27);

    // The tile's line is full width: a blank day sits at zero, so no day is a gap.
    const cost = sparklineSeries(points.map((point) => point.cost));
    const tokens = sparklineSeries(points.map((point) => point.tokens));
    expect(cost).toHaveLength(30);
    expect(cost.filter((value) => value === 0)).toHaveLength(28);
    for (const series of [cost, tokens]) {
      const path = sparklinePath(series, 100, 24);
      expect(path.match(/[ML]/g)).toHaveLength(30);
      expect(path.startsWith("M0.00 ")).toBe(true);
      expect(path.includes("L100.00 ")).toBe(true);
    }
  });

  test("a sparkline breaks at a day with nothing and stays empty with no numbers", () => {
    const path = sparklinePath([1, undefined, 3], 20, 10);
    expect(path.startsWith("M0.00")).toBe(true);
    expect(path.match(/M/g)).toHaveLength(2);
    expect(sparklinePath([undefined, undefined], 20, 10)).toBe("");
    expect(sparklinePath([], 20, 10)).toBe("");
    expect(sparklinePath([0, 0], 20, 10)).toBe(
      `M0.00 ${(10 - 0.5).toFixed(2)}L20.00 ${(10 - 0.5).toFixed(2)}`,
    );
  });

  test("a daily token leader remains identifiable inside the period’s Other total", () => {
    const days = ["2026-12-16", "2026-12-17"];
    const result = dailyModelBreakdown(
      [
        row({ day: days[0], model: "opus", fresh: 200 }),
        row({ day: days[1], model: "codex/astra", fresh: 50, cached: 950, input: 1000 }),
        row({ day: days[1], model: "terra", fresh: 10 }),
      ],
      days,
      "tokens",
      (m) => m.toUpperCase(),
      1,
    );
    expect(result.overflow.map((model) => model.label)).toEqual(["ASTRA", "TERRA"]);
    expect(result.rawByDay.get(days[1]!)?.get("astra")).toBe(60);
    expect(result.byDay.get(days[1]!)?.get(OTHER_MODEL_KEY)).toBe(80);
  });

  test("dailyModelBreakdown ranks top models, strips provider prefixes, and folds overflow into Other", () => {
    const days = ["2026-11-01", "2026-11-02"];
    const rows = [
      row({ day: "2026-11-01", model: "anthropic/opus", turns: 5, cost: 2 }),
      row({ day: "2026-11-01", model: "sonnet", turns: 3, cost: 1 }),
      row({ day: "2026-11-02", model: "opus", turns: 4, cost: 1.5 }),
      row({ day: "2026-11-02", model: "haiku", turns: 2, cost: 0.2 }),
      row({ day: "2026-11-02", model: "gemini", turns: 1, cost: 0.1 }),
      row({ day: "2026-11-03", model: "outside-range", turns: 99, cost: 50 }),
    ];
    const result = dailyModelBreakdown(rows, days, "turns", (m) => m.toUpperCase(), 2);
    expect(result.models).toEqual([
      { key: "opus", label: "OPUS", total: 9 },
      { key: "sonnet", label: "SONNET", total: 3 },
      { key: OTHER_MODEL_KEY, label: "Other", total: 3 },
    ]);
    expect(result.byDay.get("2026-11-01")?.get("opus")).toBe(5);
    expect(result.byDay.get("2026-11-01")?.get("sonnet")).toBe(3);
    expect(result.byDay.get("2026-11-02")?.get(OTHER_MODEL_KEY)).toBe(3);
    expect(result.byDay.has("2026-11-03")).toBe(false);
  });
});

test("the rolling week can split a local activity day", () => {
  const cutoff = at.getTime();
  const sessions = [{ updatedAt: cutoff - 1 }, { updatedAt: cutoff }, {}, { updatedAt: 0 }];
  expect(threadActivity(sessions, [localDay(at), "2026-11-11"], cutoff + 7 * 86400000)).toEqual({
    threads: 1,
    active: [2, 0],
  });
});

test("usage groups preserve first appearance and row order, skipping missing days only for day keys", () => {
  const a = row({ day: "b" });
  const b = row({ day: "a" });
  const c = row({ day: "b", cost: 0 });
  expect([...groupUsageRows([a, row(), b, row({ day: "" }), c], usageDay)]).toEqual([
    ["b", [a, c]],
    ["a", [b]],
  ]);
  expect(groupUsageRows([a, b], () => "").get("")).toEqual([a, b]);
});
