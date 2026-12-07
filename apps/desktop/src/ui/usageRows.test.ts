/**
 * The fold a harness's models go through on Settings › Statistics: the costliest few get a row,
 * the rest wait behind one line, a model with no list price waits there too, and a hidden model
 * leaves the table for the restore list without leaving any total.
 */

import { describe, expect, test } from "bun:test";
import { type CostTotals, emptyCost } from "../state/pricing";
import { emptyTotals, type ModelTotal } from "../state/statistics";
import { modelKey } from "../state/usagePrefs";
import { behindLine, foldedLabel, foldModels, hasMore, sumModels } from "./usageRows";

const model = (id: string, usd: number | undefined, turns = 1): ModelTotal => ({
  model: id,
  totals: { ...emptyTotals(), input: turns * 1000, output: turns * 100, turns },
  cost: (usd === undefined
    ? { unknownTurns: turns }
    : { usd, estimatedUsd: usd, unknownTurns: 0 }) as CostTotals,
});

const models = [
  model("opus", 10),
  model("gpt-6.2-sol", 4),
  model("opus-alt", 3),
  model("gemini-4-neon", 2),
  model("gemini-4-hydrogen", undefined),
  model("muse-spark-1.3", undefined),
  model("haiku", 1),
];

describe("folding a harness's models", () => {
  test("the costliest four keep a row and the rest wait behind one line", () => {
    const fold = foldModels("claude-code", models, new Set());
    expect(fold.shown.map((one) => one.model)).toEqual(["opus", "gpt-6.2-sol", "opus-alt", "gemini-4-neon"]);
    expect(fold.folded.map((one) => one.model)).toEqual(["haiku"]);
    expect(fold.unpriced.map((one) => one.model)).toEqual(["gemini-4-hydrogen", "muse-spark-1.3"]);
    expect(fold.hidden).toEqual([]);
    expect(hasMore(fold)).toBe(true);
  });

  test("a hidden model leaves the table for the restore list, wherever it ranked", () => {
    const hidden = new Set([modelKey("claude-code", "opus")]);
    const fold = foldModels("claude-code", models, hidden);
    expect(fold.hidden.map((one) => one.model)).toEqual(["opus"]);
    expect(fold.shown.map((one) => one.model)).toEqual(["gpt-6.2-sol", "opus-alt", "gemini-4-neon", "haiku"]);
    expect(fold.folded).toEqual([]);
    expect(behindLine(fold).map((one) => one.model)).toEqual(["gemini-4-hydrogen", "muse-spark-1.3"]);
  });

  test("a harness with nothing to fold draws no line", () => {
    const fold = foldModels("pi", [model("deepseek-v4.1-flash", 1)], new Set());
    expect(hasMore(fold)).toBe(false);
    expect(fold.folded).toEqual([]);
    expect(fold.unpriced).toEqual([]);
  });

  test("the folded line says how many models it stands for", () => {
    const fold = foldModels("claude-code", models, new Set());
    expect(foldedLabel(behindLine(fold))).toBe("3 more models");
    expect(foldedLabel([model("one", 1)])).toBe("1 more model");
    expect(foldedLabel([model("a", undefined), model("b", undefined)])).toBe("2 more models");
  });

  test("the folded line sums the rows it stands for, and keeps an unknown cost unknown", () => {
    const fold = foldModels("claude-code", models, new Set());
    const sum = sumModels(behindLine(fold));
    expect(sum.cost.usd).toBe(1);
    expect(sum.cost.unknownTurns).toBe(2);
    expect(sum.totals.turns).toBe(3);
    expect(sumModels(behindLine(foldModels("pi", [model("a", undefined)], new Set())).slice(0, 1))).toEqual({
      totals: behindLine(foldModels("pi", [model("a", undefined)], new Set()))[0]!.totals,
      cost: { unknownTurns: 1 },
    });
    expect(sumModels([]).cost).toEqual(emptyCost());
  });
});
