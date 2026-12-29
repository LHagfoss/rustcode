import { describe, expect, test } from "bun:test";
import {
  CYCLE_STEPS,
  cyclePatterns,
  GRID,
  PATTERNS,
  turnFlavor,
  WORKING_WORDS,
  workingLabel,
} from "./workingMotion";

describe("working indicator", () => {
  test("every pattern lights cells inside the grid and keeps moving", () => {
    for (const pattern of Object.values(PATTERNS)) {
      let dark = 0;
      for (let step = 0; step < 200; step++) {
        const lit = pattern(step);
        if (!lit.length) dark++;
        for (const { cell, level } of lit) {
          expect(cell).toBeGreaterThanOrEqual(0);
          expect(cell).toBeLessThan(GRID * GRID);
          expect(level).toBeGreaterThan(0);
          expect(level).toBeLessThanOrEqual(1);
        }
      }
      expect(dark).toBeLessThan(20);
    }
  });

  test("the cycle moves through every pattern and stays inside the grid", () => {
    const names = Object.keys(PATTERNS) as (keyof typeof PATTERNS)[];
    const cycle = cyclePatterns("snake");
    expect(cycle(0)).toEqual(PATTERNS.snake(0));
    const next = names[(names.indexOf("snake") + 1) % names.length]!;
    expect(cycle(CYCLE_STEPS + 1)).toEqual(PATTERNS[next](CYCLE_STEPS + 1));
    for (let step = 0; step < CYCLE_STEPS * names.length; step++)
      for (const { cell, level } of cycle(step)) {
        expect(cell).toBeLessThan(GRID * GRID);
        expect(level).toBeGreaterThan(0);
        expect(level).toBeLessThanOrEqual(1);
      }
  });

  test("compact status reflects active work and resets on completion", () => {
    const tool = { kind: "tool", id: "a", title: "shell", toolKind: "execute", diffs: [] } as const;
    expect(workingLabel()).toBe("Working…");
    expect(workingLabel({ ...tool, diffs: [], status: "in_progress" })).toBe("Running a command…");
    expect(workingLabel({ ...tool, diffs: [], status: "completed" })).toBe("Working…");
  });

  test("a turn keeps one word and pattern, and turns differ", () => {
    expect(turnFlavor(1700000000000)).toEqual(turnFlavor(1700000000000));
    const words = new Set(Array.from({ length: 40 }, (_, i) => turnFlavor(1700000000000 + i * 977).word));
    expect(words.size).toBeGreaterThan(5);
    for (const word of words) expect(WORKING_WORDS).toContain(word as never);
  });
});
