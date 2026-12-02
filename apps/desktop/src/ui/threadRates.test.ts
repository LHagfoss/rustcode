import { describe, expect, test } from "bun:test";
import { rateValue, type ThreadUsage, type TimedTurn, threadRates } from "./threadRates";

const turn = (over: Partial<TimedTurn>): TimedTurn => ({
  outputTokens: 2_000,
  modelMs: 40_000,
  ...over,
});

const usage: ThreadUsage = { inputTokens: 400_000, cachedTokens: 300_000 };

describe("thread rates", () => {
  test("writing speed is output tokens over model time, not the turn's whole span", () => {
    expect(threadRates([turn({})], usage, 1).perSecond).toBe(50);
  });

  test("a long turn weighs more than a short one", () => {
    const rates = threadRates(
      [turn({ outputTokens: 1_000, modelMs: 10_000 }), turn({ outputTokens: 9_000, modelMs: 90_000 })],
      usage,
      2,
    );
    expect(rates.perSecond).toBe(100);
    expect(rates.outputTokens).toBe(10_000);
    expect(rates.modelMs).toBe(100_000);
  });

  test("a turn that reported no tokens is in neither half of the average", () => {
    const rates = threadRates(
      [turn({ outputTokens: 900, modelMs: 9_000 }), turn({ outputTokens: undefined, modelMs: 500_000 })],
      usage,
      2,
    );
    expect(rates.perSecond).toBe(100);
    expect(rates.turns).toBe(1);
  });

  test("a prompt is what an average turn read, cached included", () => {
    const rates = threadRates([], usage, 4);
    expect(rates.promptPerTurn).toBe(100_000);
    expect(rates.cacheShare).toBe(0.75);
  });

  test("a harness that reported no cache leaves the share unknown, not zero", () => {
    expect(threadRates([], { inputTokens: 1_000 }, 1).cacheShare).toBeUndefined();
    expect(threadRates([], undefined, 1).promptPerTurn).toBeUndefined();
    expect(threadRates([], usage, 0).promptPerTurn).toBeUndefined();
  });

  test("a thread replayed from history keeps its prompt and cache, and no speed", () => {
    const rates = threadRates([], usage, 3);
    expect(rates.perSecond).toBeUndefined();
    expect(rateValue(rates.perSecond)).toBe("–");
    expect(rates.promptPerTurn).toBeCloseTo(133_333.33, 1);
  });

  test("a speed reads as a number, and a slow one keeps a decimal", () => {
    expect(rateValue(142.4)).toBe("142");
    expect(rateValue(8.44)).toBe("8.4");
    expect(rateValue(undefined)).toBe("–");
  });
});
