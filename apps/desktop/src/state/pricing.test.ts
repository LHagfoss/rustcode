// The price estimate behind Settings › Statistics: each harness's recorded
// counts normalized before a rate is applied, list prices for the models this
// machine runs, and a blank (never a zero) where either is unknown. The turn
// shapes are one row each, with the numbers the local store recorded.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { UsageCounts, UsageRow } from "../acp/rustcode";
import {
  addCost,
  bestCost,
  type CostInput,
  costLine,
  costOf,
  costOfRows,
  emptyCost,
  estimate,
  estimateUsd,
  formatBestCost,
  formatCost,
  isApproximate,
  normalize,
  PRICE_DATE,
  pricedModel,
  priceOf,
  rollUpCosts,
} from "./pricing";
import { emptyTotals } from "./statistics";

const counts = (over: UsageCounts): UsageCounts => ({
  input: undefined,
  output: undefined,
  cached: undefined,
  cacheWrite: undefined,
  ...over,
});

/** A `turns` row as the store recorded it: a missing count is absent. */
const codex = () => counts({ input: 491_521, cached: 424_832, output: 2_542 });
const claudeCode = () => counts({ input: 390, cached: 27_730_447, cacheWrite: 232_690, output: 88_864 });
const pi = () => counts({ input: 17_568, cached: 2_445_824, cacheWrite: 0, output: 29_857 });
const builtin = () => counts({ input: 1_000, cached: 400, output: 100 });

describe("each harness's input_tokens, normalized", () => {
  test("codex counts cached input inside input_tokens", () => {
    // harness/codex.rs:817: total.inputTokens, with cachedInputTokens a part of it.
    expect(normalize("codex", codex())).toEqual({
      uncachedInput: 66_689,
      cacheRead: 424_832,
      cacheWrite: 0,
      output: 2_542,
    });
  });

  test("the built-in harness counts cache read and cache write inside it", () => {
    // network/anthropic_messages.rs:137 adds input + cached + cache_write.
    expect(normalize("rustcode", builtin())).toEqual({
      uncachedInput: 600,
      cacheRead: 400,
      cacheWrite: 0,
      output: 100,
    });
  });

  test("claude-code reports cache read and write outside it", () => {
    // harness_usage.rs:271 reads input_tokens next to cache_read/creation.
    expect(normalize("claude-code", claudeCode())).toEqual({
      uncachedInput: 390,
      cacheRead: 27_730_447,
      cacheWrite: 232_690,
      output: 88_864,
    });
  });

  test("pi reports cache read and write outside it", () => {
    // harness_usage.rs:283 reads Pi's input next to cacheRead/cacheWrite.
    expect(normalize("pi", pi())).toEqual({
      uncachedInput: 17_568,
      cacheRead: 2_445_824,
      cacheWrite: 0,
      output: 29_857,
    });
  });

  test("antigravity reports cache reads outside it, and its Gemini models are priced", () => {
    // harness/acp_child.rs:110 reads inputTokens next to cachedReadTokens; a
    // recorded turn caches more than its whole input, so it cannot be inside.
    const neon = counts({ input: 1_613_128, cached: 24_039_326, cacheWrite: 0, output: 246_488 });
    expect(normalize("antigravity", neon)).toEqual({
      uncachedInput: 1_613_128,
      cacheRead: 24_039_326,
      cacheWrite: 0,
      output: 246_488,
    });
    // 1.613128M at 3, 24.039326M at 0.15, 0.246488M at 15.
    expect(estimateUsd("antigravity", "gemini-4-neon", neon)).toBeCloseTo(12.1426, 3);
    expect(priceOf("gemini-4-argon")).toBeDefined();
    expect(priceOf("gemini-3.8-flash")).toBeDefined();
  });

  test("a harness whose semantics are unknown yields nothing, never a guess", () => {
    expect(normalize("gemini", counts({ input: 100, cached: 50, output: 10 }))).toBeUndefined();
    expect(normalize("opencode", counts({ input: 100, output: 10 }))).toBeUndefined();
    expect(normalize("some-harness", counts({ input: 100, output: 10 }))).toBeUndefined();
  });

  test("a partial column the split needs is absent, not zero", () => {
    // No input reported: there is nothing to price.
    expect(normalize("codex", counts({ cached: 50, output: 10 }))).toBeUndefined();
    // Cached input may sit inside input_tokens, and without it the split is a guess.
    expect(normalize("codex", counts({ input: 1_000, output: 10 }))).toBeUndefined();
    // A reply no turn reported is not charged at a zero rate either.
    expect(normalize("claude-code", counts({ input: 1_000 }))).toBeUndefined();
    // Outside the input, a cache read no turn reported is simply left out.
    expect(normalize("claude-code", counts({ input: 1_000, output: 10 }))).toEqual({
      uncachedInput: 1_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 10,
    });
  });
});

describe("list prices", () => {
  test("the models this machine runs are priced, aliases included", () => {
    expect(priceOf("gpt-6.1-sol")).toBeDefined();
    expect(priceOf("gpt-6.1-terra")).toBeDefined();
    expect(priceOf("gpt-6-luna")).toBeDefined();
    expect(priceOf("deepseek/deepseek-flash")).toBeDefined();
    expect(priceOf("deepseek/deepseek-v4-pro")).toBeDefined();
    // A harness's short alias resolves to the full model.
    expect(priceOf("opus")).toEqual(priceOf("claude-opus-5-5"));
    expect(priceOf("sonnet")).toEqual(priceOf("claude-sonnet-5"));
    expect(priceOf("deepseek/flash")).toBeDefined();
  });

  test("a model the table does not know has no price, and no estimate", () => {
    expect(priceOf("gpt-9-unknown")).toBeUndefined();
    expect(priceOf("")).toBeUndefined();
    expect(priceOf(undefined)).toBeUndefined();
    expect(estimateUsd("codex", "gpt-9-unknown", codex())).toBeUndefined();
    expect(estimateUsd("codex", "", codex())).toBeUndefined();
    expect(estimateUsd("codex", undefined, codex())).toBeUndefined();
  });

  test("the table is dated", () => {
    expect(PRICE_DATE).toBe("2026-11-20");
  });
});

describe("an estimate never prices raw input_tokens", () => {
  test("codex: cached input is priced at the cache-read rate", () => {
    // 100k uncached at $2 and 900k cached at $0.10 per million, not 1M at $2.
    const usd = estimateUsd("codex", "gpt-6.1-sol", counts({ input: 1_000_000, cached: 900_000, output: 0 }));
    expect(usd).toBeCloseTo(0.29, 10);
    expect(usd).not.toBeCloseTo(2, 2);
  });

  test("pi: input is already uncached, and the cache read is charged separately", () => {
    // 1M input at $0.30 plus 1M cache read at $0.006, and 1M output at $1.20.
    const usd = estimateUsd(
      "pi",
      "deepseek/deepseek-flash",
      counts({ input: 1_000_000, cached: 1_000_000, cacheWrite: 0, output: 1_000_000 }),
    );
    expect(usd).toBeCloseTo(1.506, 10);
  });

  test("claude-code: the cache write has its own rate", () => {
    // 1M input at $4, 1M cache read at $0.20, 1M cache write at $5.
    const usd = estimateUsd(
      "claude-code",
      "opus",
      counts({ input: 1_000_000, cached: 1_000_000, cacheWrite: 1_000_000, output: 0 }),
    );
    expect(usd).toBeCloseTo(9.2, 10);
  });

  test("no estimate for an unknown harness, even with a priced model", () => {
    expect(
      estimateUsd("gemini", "gpt-6-luna", counts({ input: 1_000, cached: 500, output: 10 })),
    ).toBeUndefined();
    expect(estimateUsd("opencode", "gpt-6-luna", counts({ input: 1_000, output: 10 }))).toBeUndefined();
  });
});

describe("a row's best known cost", () => {
  const spent = (
    over: Partial<UsageCounts> & { cost?: number; turns?: number; turnsWithoutCost?: number },
    harness = "codex",
    model: string | undefined = "gpt-6-luna",
  ): CostInput => ({
    harness,
    model,
    totals: {
      ...emptyTotals(),
      ...over,
      turns: over.turns ?? 1,
    },
  });

  test("a reported cost wins and is never altered by the estimate", () => {
    // The same tokens would price at ~$2, but the harness reported $1.25.
    const row = spent({ input: 1_000_000, cached: 0, output: 0, cost: 1.25 }, "codex", "gpt-6.1-sol");
    expect(bestCost(row)).toEqual({ usd: 1.25, source: "reported" });
    expect(estimateUsd("codex", "gpt-6.1-sol", row.totals)).toBeCloseTo(2, 10);
  });

  test("a row the harness did not price is estimated", () => {
    const row = spent({ input: 1_000_000, cached: 0, output: 0 });
    expect(bestCost(row)).toEqual({ usd: 0.1, source: "estimated" });
    expect(costOf(row)).toEqual({ usd: 0.1, estimatedUsd: 0.1, unknownTurns: 0 });
  });

  test("a row with neither is unknown, and its turns are counted not zeroed", () => {
    const row = spent({ input: 1_000_000, cached: 0, output: 0, turns: 3 }, "codex", "gpt-9-unknown");
    expect(bestCost(row)).toEqual({ source: "unknown" });
    expect(costOf(row)).toEqual({ unknownTurns: 3 });
    // An unknown harness with a priced model is not priced either.
    expect(bestCost(spent({ input: 1_000, output: 10 }, "gemini"))).toEqual({ source: "unknown" });
  });

  test("a thread row with no model falls back to unknown", () => {
    expect(bestCost(spent({ input: 1_000, output: 10 }, "codex", undefined)).source).toBe("unknown");
  });

  test("a reported row still counts the turns that reported no cost", () => {
    const row = spent({
      input: 1_000,
      output: 100,
      cost: 11.55,
      turns: 192,
      turnsWithoutCost: 31,
    });
    expect(costOf(row)).toEqual({ usd: 11.55, reportedUsd: 11.55, unknownTurns: 31 });
    // The headline, the table tooltip and a thread row all read this.
    expect(costLine(costOf(row))).toBe("$11.55 reported, 31 turns unknown");
  });

  test("an estimated row prices every turn it has, so none is unknown", () => {
    const row = spent({
      input: 1_000_000,
      cached: 0,
      output: 0,
      turns: 5,
      turnsWithoutCost: 5,
    });
    const cost = costOf(row);
    expect(cost.estimatedUsd).toBeCloseTo(0.1, 10);
    expect(cost.unknownTurns).toBe(0);
  });

  test("a thread's cost line says which number it is", () => {
    expect(costLine({ usd: 2.5, reportedUsd: 2.5, unknownTurns: 0 })).toBe("$2.50 reported");
    expect(costLine({ usd: 0.1, estimatedUsd: 0.1, unknownTurns: 0 })).toBe("≈$0.10 estimated");
    expect(costLine({ usd: 2.6, reportedUsd: 2.5, estimatedUsd: 0.1, unknownTurns: 0 })).toBe(
      "≈$2.60, part estimated",
    );
    expect(costLine({ unknownTurns: 4 })).toBe("cost unknown");
    expect(costLine({ usd: 1.2, estimatedUsd: 1.2, unknownTurns: 3 })).toBe(
      "≈$1.20 estimated, 3 turns unknown",
    );
    expect(formatCost(0.001)).toBe("<$0.01");
    expect(formatCost(undefined)).toBe("unknown");
  });

  test("the roll-up splits the parts and adds each row only once", () => {
    const total = rollUpCosts([
      spent({ input: 1_000, cached: 0, output: 0, cost: 2.5 }, "codex", "gpt-6-luna"),
      spent({ input: 1_000_000, cached: 0, output: 0 }),
      spent({ input: 1_000_000, cached: 0, output: 0, turns: 3 }, "codex", "gpt-9-unknown"),
    ]);
    expect(total.reportedUsd).toBe(2.5);
    expect(total.estimatedUsd).toBeCloseTo(0.1, 10);
    expect(total.usd).toBeCloseTo(2.6, 10);
    expect(total.unknownTurns).toBe(3);
  });

  test("nothing known has no total at all, never $0", () => {
    expect(rollUpCosts([])).toEqual({ unknownTurns: 0 });
    expect(rollUpCosts([spent({}, "codex", "gpt-9-unknown")]).usd).toBeUndefined();
  });

  test("adding keeps each part absent until one side has it", () => {
    expect(addCost(emptyCost(), { usd: 1.5, reportedUsd: 1.5, unknownTurns: 0 })).toEqual({
      usd: 1.5,
      reportedUsd: 1.5,
      unknownTurns: 0,
    });
    expect(addCost({ usd: 1, estimatedUsd: 1, unknownTurns: 2 }, { unknownTurns: 1 })).toEqual({
      usd: 1,
      estimatedUsd: 1,
      unknownTurns: 3,
    });
  });
});

describe("the models a harness names", () => {
  test("Claude Code's aliases name the current models", () => {
    expect(priceOf("fable")).toEqual(priceOf("claude-fable-5-2"));
    expect(priceOf("claude-opus-5")?.output).toBe(25);
    expect(priceOf("claude-sonnet-5.5")).toEqual(priceOf("claude-sonnet-5-5"));
  });

  test("a router's provider prefix prices the model it names", () => {
    expect(priceOf("openrouter/openai/gpt-6.1-sol")).toEqual(priceOf("gpt-6.1-sol"));
    expect(priceOf("opencode/gpt-6.1-sol")).toEqual(priceOf("gpt-6.1-sol"));
  });

  test("a free tier and an unknown model stay unpriced", () => {
    expect(priceOf("opencode/deepseek-v4.1-flash-free")).toBeUndefined();
    expect(priceOf("some/unknown-model")).toBeUndefined();
  });
});

describe("a report's spend by model", () => {
  test("a reported row and an estimated one add up, marked as an estimate", () => {
    const row = (harness: string, model: string, over: Partial<UsageRow>): UsageRow => ({
      ...emptyTotals(),
      harness,
      model,
      turns: 1,
      ...over,
    });
    const cost = costOfRows([
      row("claude-code", "opus", { input: 10, output: 10, cost: 1 }),
      row("codex", "gpt-6-luna", { input: 1_000_000, cached: 0, output: 0 }),
    ]);
    expect(cost.reportedUsd).toBe(1);
    expect(cost.estimatedUsd).toBeCloseTo(0.1);
    expect(formatBestCost(cost)).toBe("≈$1.10");
    expect(formatBestCost(costOfRows([row("claude-code", "opus", { cost: 2 })]))).toBe("$2.00");
  });
});

describe("a version the table has not listed is priced as its tier", () => {
  test("the newest model of a tier borrows that tier's nearest price, and says so", () => {
    expect(pricedModel("gpt-6.2-sol")?.pricedAs).toBe("gpt-6.1-sol");
    expect(priceOf("gpt-6.2-sol")).toEqual(priceOf("gpt-6.1-sol"));
    expect(pricedModel("gpt-5.6-sol")?.pricedAs).toBe("gpt-6.1-sol");
    expect(pricedModel("claude-opus-5-6")?.pricedAs).toBe("claude-opus-5-5");
    expect(priceOf("claude-opus-5-6")).toEqual(priceOf("claude-opus-5-5"));
  });

  test("an exact id keeps its own name, and a router prefix is priced as the model it names", () => {
    expect(pricedModel("gpt-6.1-sol")?.pricedAs).toBe("gpt-6.1-sol");
    expect(pricedModel("openrouter/openai/gpt-6.2-sol")?.pricedAs).toBe("gpt-6.1-sol");
    expect(pricedModel("deepseek-ai/DeepSeek-V4.1-Flash")?.pricedAs).toBe("deepseek/deepseek-v4.1-flash");
    expect(pricedModel("deepseek-ai/DeepSeek-V4.1-Flash-ultra")).toBeUndefined();
  });

  test("a tier no listed model belongs to is still unknown, never zero", () => {
    expect(pricedModel("gemini-4-hydrogen")).toBeUndefined();
    expect(pricedModel("thinkingmachines/Inkling")).toBeUndefined();
    expect(pricedModel("muse-spark-1.3")).toBeUndefined();
    expect(pricedModel("gpt-6.2-sol-free")).toBeUndefined();
  });

  test("an estimate reports the model whose price it used", () => {
    const word = estimate("codex", "gpt-6.2-sol", codex());
    expect(word?.pricedAs).toBe("gpt-6.1-sol");
    expect(word?.usd).toBeCloseTo(estimateUsd("codex", "gpt-6.1-sol", codex())!, 12);
  });
});

describe("the engine's own figures", () => {
  const totals = (over: Partial<UsageRow>) => ({ ...emptyTotals(), turns: 4, ...over });

  test("a row that carries them is never priced again here", () => {
    const cost = costOf({
      harness: "codex",
      model: "gpt-6.1-sol",
      totals: totals({
        input: 1_000_000,
        cached: 0,
        output: 0,
        cost: 1,
        bestCost: 4,
        reportedCost: 1,
        estimatedCost: 2.5,
        roughCost: 0.5,
        turnsWithoutBestCost: 1,
      }),
    });
    expect(cost).toEqual({ usd: 4, reportedUsd: 1, estimatedUsd: 2.5, roughUsd: 0.5, unknownTurns: 1 });
    expect(formatBestCost(cost)).toBe("≈$4.00");
    expect(costLine(cost)).toBe("≈$4.00, part estimated, 1 turn unknown");
  });

  test("a guess that a turn cost nothing does not make the total approximate", () => {
    const cost = costOf({
      harness: "claude-code",
      totals: totals({ bestCost: 2, reportedCost: 2, roughCost: 0, turnsWithoutBestCost: 0 }),
    });
    expect(isApproximate(cost)).toBe(false);
    expect(formatBestCost(cost)).toBe("$2.00");
  });

  test("a rebuilt or rough part alone still reads as approximate", () => {
    expect(formatBestCost({ usd: 1, rebuiltUsd: 1, unknownTurns: 0 })).toBe("≈$1.00");
    expect(costLine({ usd: 1, roughUsd: 1, unknownTurns: 0 })).toBe("≈$1.00 estimated");
  });

  test("ships the same list prices as the table here", () => {
    const line =
      /\{ input = ([\d.]+), cached_input = ([\d.]+), cache_write = ([\d.]+), output = ([\d.]+)|effective_from = "[\d-]+", input = ([\d.]+), cached_input = ([\d.]+), cache_write = ([\d.]+), output = ([\d.]+)/g;
    const file = readFileSync(
      join(import.meta.dir, "../../../../rustcode/engine/src/data_store/prices.toml"),
      "utf8",
    );
    const models = [...file.matchAll(/^"([^"]+)" = (\{ input.*)$/gm)];
    expect(models.length).toBeGreaterThan(10);
    for (const [, id, rates] of models) {
      const versions = [...rates!.matchAll(line)].map((match) => {
        const [input, cacheRead, cacheWrite, output] = match
          .slice(1)
          .filter((rate) => rate !== undefined)
          .map(Number);
        return { input, cacheRead, cacheWrite, output };
      });
      expect(versions).toContainEqual(priceOf(id) as never);
    }
    expect(file).toContain(`as_of = "${PRICE_DATE}"`);
  });
});
