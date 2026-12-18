import { describe, expect, test } from "bun:test";
import budget from "./perf-budget.json";
import { overBudget } from "./perfBudget";
import {
  hasReplayLines,
  type OpenOutcome,
  type OpenSnapshot,
  openReadiness,
  toContent,
} from "./perfReadiness";

const long: OpenSnapshot = { thread: "perf-long", phase: "loaded", shown: "perf-long", rows: 6, items: 2000 };

describe("openReadiness", () => {
  test("a long open is ready once its own rows are drawn", () => {
    expect(openReadiness(long)).toEqual({ ready: true });
    expect(openReadiness({ ...long, rows: 4 })).toEqual({ ready: true });
  });

  test("a short replay is ready with fewer rows than the long fixture expects", () => {
    expect(openReadiness({ ...long, thread: "perf-real", shown: "perf-real", rows: 2, items: 2 })).toEqual({
      ready: true,
    });
    expect(openReadiness({ ...long, thread: "perf-real", shown: "perf-real", rows: 1, items: 1 })).toEqual({
      ready: true,
    });
  });

  test("rows left over from the previous thread are not this thread's content", () => {
    expect(openReadiness({ ...long, thread: "perf-real", shown: "perf-long" })).toEqual({
      ready: false,
      why: "other-thread",
    });
  });

  test("loaded with no rows drawn is not ready", () => {
    expect(openReadiness({ ...long, rows: 0 })).toEqual({ ready: false, why: "no-rows" });
  });

  test("loaded with no expected rows is not ready", () => {
    expect(openReadiness({ ...long, thread: "perf-real", shown: "perf-real", rows: 0, items: 0 })).toEqual({
      ready: false,
      why: "no-rows",
    });
  });

  test("a partial draw of a long thread is not ready", () => {
    expect(openReadiness({ ...long, rows: 3 })).toEqual({ ready: false, why: "no-rows" });
  });

  test("still loading, or no transcript on screen, is not ready", () => {
    expect(openReadiness({ ...long, phase: "loading" })).toEqual({ ready: false, why: "not-loaded" });
    expect(openReadiness({ ...long, phase: undefined, rows: 0 })).toEqual({
      ready: false,
      why: "not-loaded",
    });
    expect(openReadiness({ ...long, shown: undefined, rows: 0 })).toEqual({ ready: false, why: "not-shown" });
  });
});

describe("toContent", () => {
  test("a ready wait reports its own elapsed time", () => {
    expect(toContent({ ready: true, ms: 1234.56 })).toBe(1234.56);
  });

  test("a wait cut short stays unreadable even though the thread loaded right after", () => {
    const late: OpenSnapshot = { ...long, phase: "loaded", rows: 8 };
    const outcome: OpenOutcome = {
      ready: false,
      ms: 5000,
      why: "not-loaded",
      seen: { ...late, phase: "loading" },
    };
    expect(openReadiness(late).ready).toBe(true);
    expect(toContent(outcome)).toBe(">5000 (not-loaded: phase loading, rows 8, items 2000, shown perf-long)");
  });

  test("a failed wait breaches the budget even when it gave up under the budget", () => {
    const short = toContent({
      ready: false,
      ms: 5000,
      why: "other-thread",
      seen: { ...long, shown: "perf-real" },
    });
    expect(typeof short).toBe("string");
    expect(overBudget({ "open2000.toContentMs": short }, { "open2000.toContentMs": 20000 })).toEqual([
      `open2000.toContentMs: ${short} (budget 20000)`,
    ]);
  });

  test("slow opens and reopens breach the checked-in budgets even when ready", () => {
    const run = {
      "open2000.toContentMs": toContent({ ready: true, ms: 11_500 }),
      "reopen2000.toContentMs": toContent({ ready: true, ms: 900 }),
    };
    expect(run["open2000.toContentMs"]).toBe(11_500);
    expect(run["reopen2000.toContentMs"]).toBe(900);
    for (const metric of ["open2000.toContentMs", "reopen2000.toContentMs"] as const) {
      expect(overBudget(run, { [metric]: budget[metric] })).toHaveLength(1);
    }
  });
});

describe("hasReplayLines", () => {
  test("an empty or blank replay has nothing to open", () => {
    expect(hasReplayLines([])).toBe(false);
    expect(hasReplayLines(["", "   ", "\n"])).toBe(false);
    expect(hasReplayLines(["", '{"params":{}}'])).toBe(true);
  });
});
