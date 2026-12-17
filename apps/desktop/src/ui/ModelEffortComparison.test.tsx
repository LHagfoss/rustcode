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
      "10s · partial",
      "2",
    ]);
  });
});
