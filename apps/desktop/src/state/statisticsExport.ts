import type { UsageReport } from "../acp/rustcode";
import { toCsv } from "../lib/markdownTable";
import { PAGE_FRESH_MS } from "./pageCache";
import type { StatsPeriod } from "./period";

export interface ComparisonExportContext {
  period: StatsPeriod;
  since?: string;
  utcOffsetMinutes: number;
  scope: string;
  coverage: string | null;
  exportedAt: string;
}

export function responseTimes(received: UsageReport["received"], now: number) {
  return (received ?? []).map(({ host, at }) => ({
    machine: host || "This computer",
    received_at: at === null ? null : new Date(at).toISOString(),
    stale: at === null || !Number.isFinite(now) ? null : now - at >= PAGE_FRESH_MS,
  }));
}

export function comparisonExport(report: UsageReport, context: ComparisonExportContext) {
  return {
    version: 1,
    view: report.groupBy,
    period: context.period,
    since: context.since ?? null,
    utc_offset_minutes: context.utcOffsetMinutes,
    machine_scope: context.scope,
    coverage: context.coverage ?? "No unavailable machines reported",
    freshness: responseTimes(report.received, Date.parse(context.exportedAt)),
    exported_at: context.exportedAt,
    truncated: report.truncated,
    catalog_dates: (report.priceCatalogs ?? []).map((catalog) => ({
      machine: catalog.host || "This computer",
      as_of: catalog.asOf,
    })),
    rows: report.rows.map((row) => ({
      ...(row.groupLabel !== undefined
        ? { group_label: row.groupLabel || null, source_machine: row.sourceHost || "This computer" }
        : {}),
      harness: row.groupLabel === undefined ? row.harness : null,
      model: row.model ?? null,
      effort: row.effort ?? null,
      input_tokens: row.input ?? null,
      input_missing_turns: row.turnsWithoutInputTokens,
      output_tokens: row.output ?? null,
      output_missing_turns: row.turnsWithoutOutputTokens,
      cached_input_tokens: row.cached ?? null,
      cached_input_missing_turns: row.turnsWithoutCachedTokens,
      harness_cost_usd: row.cost ?? null,
      harness_cost_missing_turns: row.turnsWithoutCost,
      estimated_api_equivalent_usd: row.apiEquivalent ?? null,
      estimated_api_partial:
        row.apiEquivalent === undefined
          ? null
          : row.apiPricedTurns !== row.turns || row.apiCounterGaps === undefined || row.apiCounterGaps > 0,
      estimated_api_priced_turns: row.apiPricedTurns ?? null,
      estimated_api_counter_gaps: row.apiCounterGaps ?? null,
      turn_time_ms: row.totalTurnMs ?? null,
      timed_turns: row.timedTurns ?? null,
      turns: row.turns,
    })),
  };
}

export function comparisonCsv(report: ReturnType<typeof comparisonExport>): string {
  const { rows, catalog_dates, ...metadata } = report;
  const flattened = {
    ...metadata,
    freshness: JSON.stringify(metadata.freshness),
    catalog_dates: JSON.stringify(catalog_dates),
  };
  const fields = [
    ...(report.view === "model_effort" ? [] : ["group_label" as const, "source_machine" as const]),
    "harness",
    "model",
    "effort",
    "input_tokens",
    "input_missing_turns",
    "output_tokens",
    "output_missing_turns",
    "cached_input_tokens",
    "cached_input_missing_turns",
    "harness_cost_usd",
    "harness_cost_missing_turns",
    "estimated_api_equivalent_usd",
    "estimated_api_partial",
    "estimated_api_priced_turns",
    "estimated_api_counter_gaps",
    "turn_time_ms",
    "timed_turns",
    "turns",
  ] as const;
  const header = [...Object.keys(flattened), ...fields];
  return toCsv({
    header,
    rows: rows.map((row) =>
      [...Object.values(flattened), ...fields.map((field) => row[field] ?? null)].map(comparisonCell),
    ),
  });
}

export const comparisonCell = (value: string | number | boolean | null): string => {
  if (value === null) return "";
  if (typeof value !== "string") return String(value);
  return /^[\s]*[=+@\-\t\r]/.test(value) ? `'${value}` : value;
};
