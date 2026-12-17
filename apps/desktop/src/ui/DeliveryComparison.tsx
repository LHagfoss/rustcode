import { arr, type Json, num, obj, str } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { toCsv } from "../lib/markdownTable";
import { coverageLine } from "../state/fleetUsage";
import { formatCost } from "../state/pricing";
import { type ComparisonExportContext, comparisonCell } from "../state/statisticsExport";
import { type FleetGap, Loading, Row, useEngineData } from "./settingsKit";

export function deliverySql(since: string | undefined, offset: number) {
  const start = since ? new Date(Date.parse(`${since}T00:00:00Z`) - offset * 60000).toISOString() : undefined;
  return `SELECT harness, model, effort, COUNT(*) AS decided,
SUM(state = 'merged') AS merged, SUM(recorded_rate_limits) AS interruptions,
SUM(turns_without_cost) AS missing_costs,
CASE WHEN COUNT(reported_cost_usd) = COUNT(*) THEN SUM(reported_cost_usd) * 1.0 / NULLIF(SUM(state = 'merged'), 0) END AS reported_usd_per_merge
FROM thread_delivery
WHERE state IN ('merged','closed') AND harness IS NOT NULL AND model IS NOT NULL AND effort IS NOT NULL
${start ? `AND julianday(first_turn) >= julianday('${start}')` : ""}
GROUP BY harness, model, effort ORDER BY decided DESC, harness, model, effort`;
}

export function parseDelivery(value: Json) {
  const data = obj(value);
  const rows = arr(data?.rows).map((entry) => {
    const r = obj(entry);
    const harness = str(r?.harness),
      model = str(r?.model),
      effort = str(r?.effort),
      decided = num(r?.decided),
      merged = num(r?.merged),
      interruptions = num(r?.interruptions),
      missing_costs = num(r?.missing_costs);
    if (
      !harness ||
      !model ||
      !effort ||
      decided === undefined ||
      merged === undefined ||
      interruptions === undefined ||
      missing_costs === undefined
    )
      throw new Error("Incomplete delivery report");
    return {
      machine: "This computer",
      harness,
      model,
      effort,
      decided,
      merged,
      interruptions,
      missing_costs,
      reported_usd_per_merge: num(r?.reported_usd_per_merge) ?? null,
    };
  });
  return { rows, truncated: data?.truncated === true, covered: [""], missing: [] as FleetGap[] };
}
type Report = ReturnType<typeof parseDelivery>;
export function combineDelivery(parts: { host: string; data: Report }[], missing: FleetGap[]): Report {
  return {
    rows: parts.flatMap(({ host, data }) =>
      data.rows.map((r) => ({ ...r, machine: host || "This computer" })),
    ),
    covered: parts.map((p) => p.host),
    missing,
    truncated: parts.some((p) => p.data.truncated),
  };
}

export function useDelivery(
  hosts: readonly string[],
  paired: readonly string[],
  names: Record<string, string>,
  since: string | undefined,
  offset: number,
  skip: boolean,
) {
  const result = useEngineData(
    Method.dataQuery,
    parseDelivery,
    { sql: deliverySql(since, offset), limit: 1000 },
    { hosts, combine: combineDelivery, skip },
  );
  const coverage = result.data
    ? coverageLine({ ...result.data, paired, name: (host) => names[host] ?? host })
    : null;
  return { ...result, coverage };
}

export type Delivery = ReturnType<typeof useDelivery>;

export function deliveryText(data: Report, context: ComparisonExportContext, format: "csv" | "json") {
  const metadata = {
    version: 1,
    view: "delivery",
    period: context.period,
    since: context.since ?? null,
    utc_offset_minutes: context.utcOffsetMinutes,
    machine_scope: context.scope,
    coverage: context.coverage,
    covered: JSON.stringify(data.covered),
    truncated: data.truncated,
    exported_at: context.exportedAt,
    freshness: "Read time not recorded",
  };
  if (format === "json")
    return JSON.stringify({ ...metadata, covered: data.covered, rows: data.rows }, null, 2);
  return toCsv({
    header: [...Object.keys(metadata), ...Object.keys(data.rows[0] ?? {})],
    rows: data.rows.map((r) => [...Object.values(metadata), ...Object.values(r)].map(comparisonCell)),
  });
}

export function DeliveryComparison({
  delivery,
  names,
}: {
  delivery: Delivery;
  names: Record<string, string>;
}) {
  const { data, error, reload } = delivery;
  if (!data) return <Loading error={error} onRetry={() => void reload()} />;
  return (
    <>
      {error && <p className="text-warning">Could not refresh delivery results. {error}</p>}
      {data.truncated && (
        <p className="px-4 py-2 text-caption text-warning">
          Some groups are missing. Each machine returns up to 1,000 groups.
        </p>
      )}
      {data.rows.length ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[700px] text-left text-body">
            <thead className="text-caption text-fg-muted">
              <tr>
                {["Model and effort", "Machine", "Merged / decided", "Rate limits", "Cost per merge"].map(
                  (label) => (
                    <th key={label} scope="col" className="px-4 py-3 font-medium">
                      {label}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr
                  key={JSON.stringify([r.machine, r.harness, r.model, r.effort])}
                  className="border-border border-t"
                >
                  <td className="px-4 py-3">
                    {r.model}
                    <div className="text-caption text-fg-muted">
                      {r.harness} · {r.effort}
                    </div>
                  </td>
                  <td className="px-4 py-3">{names[r.machine] ?? r.machine}</td>
                  <td className="px-4 py-3 tabular-nums">
                    {r.merged} / {r.decided}
                  </td>
                  <td className="px-4 py-3 tabular-nums">{r.interruptions}</td>
                  <td className="px-4 py-3 tabular-nums">
                    {r.merged === 0
                      ? "No merges"
                      : r.reported_usd_per_merge === null
                        ? "Not reported"
                        : formatCost(r.reported_usd_per_merge)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Row title="No comparable pull requests in this period" />
      )}
    </>
  );
}
