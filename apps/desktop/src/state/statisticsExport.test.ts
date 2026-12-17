import { describe, expect, test } from "bun:test";
import { parseUsageReport } from "../acp/rustcode";
import { mergeUsageReports } from "./fleetUsage";
import { comparisonCsv, comparisonExport } from "./statisticsExport";

const report = parseUsageReport({
  group_by: "model_effort",
  truncated: true,
  rows: [
    {
      harness: "codex",
      model: '=HYPERLINK("bad")',
      effort: "high",
      turns: 2,
      input_tokens: 0,
      output_tokens: null,
      turns_without_output_tokens: 2,
      cost_usd: 1.25,
      turns_without_cost: 1,
      total_turn_ms: 500,
      timed_turns: 1,
      prompt: "secret prompt",
      source_code: "private source",
    },
  ],
  tokens: {
    pricing: { source: "secret catalog source", as_of: "2026-01-01" },
    rows: [
      {
        harness: "codex",
        model: '=HYPERLINK("bad")',
        effort: "high",
        priced_turns: 1,
        estimated_api_equivalent_usd: 0.3,
        unknown: { uncached_input: 1, cached_read: 0, cache_write: 0, output: 1 },
      },
    ],
  },
});
const data = comparisonExport(
  {
    ...report,
    received: [
      { host: "", at: Date.parse("2026-01-07T11:59:30Z") },
      { host: "peer", at: null },
    ],
  },
  {
    period: "7d",
    since: "2026-01-01",
    utcOffsetMinutes: 60,
    scope: "All machines",
    coverage: "Covers this computer, server unavailable",
    exportedAt: "2026-01-07T12:00:00Z",
  },
);

describe("model comparison export", () => {
  test("keeps numeric coverage and filters while excluding unrequested content", () => {
    expect(data.period).toBe("7d");
    expect(data.since).toBe("2026-01-01");
    expect(data.truncated).toBe(true);
    expect(data.coverage).toContain("server unavailable");
    expect(data.freshness).toEqual([
      { machine: "This computer", received_at: "2026-01-07T11:59:30.000Z", stale: true },
      { machine: "peer", received_at: null, stale: null },
    ]);
    expect(data.catalog_dates).toEqual([{ machine: "This computer", as_of: "2026-01-01" }]);
    expect(data.rows[0]).toMatchObject({
      input_tokens: 0,
      output_tokens: null,
      output_missing_turns: 2,
      harness_cost_usd: 1.25,
      harness_cost_missing_turns: 1,
      estimated_api_equivalent_usd: 0.3,
      estimated_api_partial: true,
      estimated_api_priced_turns: 1,
      estimated_api_counter_gaps: 2,
      turn_time_ms: 500,
      timed_turns: 1,
      turns: 2,
    });
    const json = JSON.stringify(data);
    expect(json).not.toContain("secret prompt");
    expect(json).not.toContain("private source");
    expect(json).not.toContain("secret catalog source");
  });

  test("CSV escapes formulas and preserves the same values and partial coverage", () => {
    const csv = comparisonCsv(data);
    const [header, values] = csv.split("\r\n");
    expect(header).toContain(
      "estimated_api_equivalent_usd,estimated_api_partial,estimated_api_priced_turns,estimated_api_counter_gaps",
    );
    expect(values).toContain('"Covers this computer, server unavailable"');
    expect(values).toContain('"\'=HYPERLINK(""bad"")"');
    expect(values).toContain(",0,0,,2,");
    expect(values).toEndWith(",1.25,1,0.3,true,1,2,500,1,2");
    expect(csv).toContain("11:59:30.000Z");
    expect(csv).not.toContain("secret");
  });
});

test("comparison groups keep each source and pair prices by label across reordered rows", () => {
  for (const group of ["project", "account", "machine"]) {
    const read = parseUsageReport({
      group_by: group,
      rows: [
        { [group]: "work", turns: 1 },
        { [group]: "", turns: 1 },
      ],
      tokens: {
        rows: [
          { [group]: "", estimated_api_equivalent_usd: 0 },
          { [group]: "work", estimated_api_equivalent_usd: 2 },
        ],
      },
    });
    const merged = mergeUsageReports([
      { host: "", report: read },
      { host: "peer", report: read },
    ]);
    const result = comparisonExport(merged, {
      period: "all",
      scope: "all",
      coverage: null,
      utcOffsetMinutes: 0,
      exportedAt: "2026-01-01",
    });
    expect(result.view).toBe(group);
    expect(result.rows.map((r) => [r.source_machine, r.group_label, r.estimated_api_equivalent_usd])).toEqual(
      [
        ["This computer", "work", 2],
        ["This computer", null, 0],
        ["peer", "work", 2],
        ["peer", null, 0],
      ],
    );
    expect(comparisonCsv(result)).toContain("work,peer");
  }
});
