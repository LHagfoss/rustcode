import { describe, expect, test } from "bun:test";
import { parseUsageReport } from "../acp/rustcode";
import { comparisonValues } from "./ModelEffortComparison";

describe("model and effort comparison", () => {
  test("separates reported numbers from absent and partial fields", () => {
    const report = parseUsageReport({
      group_by: "model_effort",
      rows: [
        {
          harness: "codex",
          model: "m",
          effort: "high",
          turns: 2,
          input_tokens: 1000,
          output_tokens: null,
          cached_tokens: 0,
          cost_usd: 0.25,
          total_turn_ms: 10000,
          timed_turns: 1,
          turns_without_input_tokens: 1,
          turns_without_cost: 1,
        },
      ],
    });
    expect(comparisonValues(report.rows[0]!)).toEqual([
      "1k · partial",
      "Not reported",
      "0",
      "$0.25 · partial",
      "Not available",
      "10s · partial",
      "2",
    ]);
  });
  test("joins catalog estimates by harness, model and effort and marks incomplete counters", () => {
    const report = parseUsageReport({
      group_by: "model_effort",
      rows: [
        { harness: "codex", model: "m", effort: "high", turns: 2, cost_usd: 0 },
        { harness: "codex", model: "m", effort: "low", turns: 1 },
        { harness: "codex", model: "other", effort: "high", turns: 1 },
      ],
      tokens: {
        pricing: { source: "Provider list", as_of: "2026-01-01" },
        rows: [
          {
            harness: "codex",
            model: "m",
            effort: "low",
            estimated_api_equivalent_usd: 0,
            priced_turns: 1,
            unknown: { uncached_input: 0, cached_read: 0, cache_write: 0, output: 0 },
          },
          {
            harness: "codex",
            model: "m",
            effort: "high",
            estimated_api_equivalent_usd: 3,
            priced_turns: 2,
            unknown: { uncached_input: 1, cached_read: 0, cache_write: 0, output: 0 },
          },
          {
            harness: "codex",
            model: "other",
            effort: "high",
            estimated_api_equivalent_usd: "unknown",
            priced_turns: 0,
          },
        ],
      },
    });
    expect(comparisonValues(report.rows[0]!)[3]).toBe("$0.00");
    expect(comparisonValues(report.rows[0]!)[4]).toBe("$3.00 · partial");
    expect(comparisonValues(report.rows[1]!)[4]).toBe("$0.00");
    expect(comparisonValues(report.rows[2]!)[4]).toBe("Not available");
    expect(report.priceCatalogs).toEqual([{ host: "", source: "Provider list", asOf: "2026-01-01" }]);
  });
});
