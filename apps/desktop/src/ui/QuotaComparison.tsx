import type { Json } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { toCsv } from "../lib/markdownTable";
import { saveText } from "../lib/native";
import { coverageLine } from "../state/fleetUsage";
import { comparisonCell, responseTimes } from "../state/statisticsExport";
import { toast } from "../state/toastActions";
import { CopyButton } from "./CopyButton";
import { ResponseTimes } from "./ModelEffortComparison";
import { parseQuotaHistory } from "./QuotaHistory";
import { Action, type FleetGap, Group, Loading, Row, useEngineData } from "./settingsKit";

export function quotaComparisonSql(since: string | undefined, offset: number) {
  const start = since ? new Date(Date.parse(`${since}T00:00:00Z`) - offset * 60000).toISOString() : undefined;
  return `WITH readings AS (
    SELECT *, COALESCE(julianday(source_as_of,'unixepoch'),julianday(recorded_at)) AS observed
    FROM quota_observations
  ), ranked AS (
    SELECT *, MAX(used_percent) OVER pool AS peak_percent,
      ROW_NUMBER() OVER (pool ORDER BY observed DESC,id DESC) AS position
    FROM readings WHERE observed IS NOT NULL ${start ? `AND observed >= julianday('${start}')` : ""}
    WINDOW pool AS (PARTITION BY harness,account,plan,window_label,window_minutes)
  ) SELECT id, recorded_at, source_as_of, harness, account, plan, window_label, used_percent,
    peak_percent, window_minutes, resets_at FROM ranked WHERE position=1 ORDER BY observed DESC,id DESC`;
}

export function quotaReport(value: Json) {
  const data = parseQuotaHistory(value);
  return {
    rows: data.rows.map((r) => ({
      machine: "This computer",
      harness: r.harness,
      account: r.account,
      plan: r.plan ?? null,
      window: r.window,
      minutes: r.minutes ?? null,
      latest_percent: r.used,
      peak_percent: r.peak ?? null,
      recorded_at: r.recordedAt,
      source_unix: r.sourceAt ?? null,
      reset_unix: r.resetsAt ?? null,
    })),
    truncated: data.truncated,
    received: [{ host: "", at: Date.now() }],
    covered: [""],
    missing: [] as FleetGap[],
  };
}
type Report = ReturnType<typeof quotaReport>;
export function combineQuota(parts: { host: string; data: Report }[], missing: FleetGap[]): Report {
  return {
    rows: parts.flatMap(({ host, data }) =>
      data.rows.map((row) => ({ ...row, machine: host || "This computer" })),
    ),
    truncated: parts.some((p) => p.data.truncated),
    received: parts.flatMap(({ host, data }) => data.received.map(({ at }) => ({ host, at }))),
    covered: parts.map((p) => p.host),
    missing,
  };
}

export function useQuotaComparison(
  hosts: readonly string[],
  since: string | undefined,
  offset: number,
  skip: boolean,
) {
  return useEngineData(
    Method.dataQuery,
    quotaReport,
    { sql: quotaComparisonSql(since, offset), limit: 1000 },
    { hosts, skip, combine: combineQuota },
  );
}

export function quotaText(
  data: Report,
  format: "csv" | "json",
  since: string | undefined,
  offset: number,
  coverage: string | null,
  now: number,
) {
  const freshness = responseTimes(data.received, now);
  const meta = {
    view: "quota",
    since: since ?? null,
    utc_offset_minutes: offset,
    coverage,
    truncated: data.truncated,
    exported_at: new Date(now).toISOString(),
    freshness: JSON.stringify(freshness),
  };
  if (format === "json") return JSON.stringify({ ...meta, freshness, rows: data.rows }, null, 2);
  return toCsv({
    header: [...Object.keys(meta), ...Object.keys(data.rows[0] ?? {})],
    rows: data.rows.map((row) => [...Object.values(meta), ...Object.values(row)].map(comparisonCell)),
  });
}

export function QuotaComparison({
  result,
  names,
  paired,
  since,
  offset,
}: {
  result: ReturnType<typeof useQuotaComparison>;
  names: Record<string, string>;
  paired: readonly string[];
  since?: string;
  offset: number;
}) {
  const { data, error, reload } = result;
  if (!data) return <Loading error={error} onRetry={() => void reload()} />;
  const coverage = coverageLine({ ...data, paired, name: (host) => names[host] ?? host });
  const save = async (format: "csv" | "json") => {
    try {
      if (
        await saveText(
          `rustcode-quota.${format}`,
          quotaText(data, format, since, offset, coverage, Date.now()),
        )
      )
        toast("Quota comparison exported", "success");
    } catch (e) {
      toast(`Could not export quota comparison: ${String(e)}`, "error");
    }
  };
  return (
    <Group
      title="Account quota"
      action={
        <div className="flex gap-2">
          <CopyButton label="Copy SQL" text={quotaComparisonSql(since, offset)} />
          {(["csv", "json"] as const).map((format) => (
            <Action
              key={format}
              quiet
              size="sm"
              disabled={!data.rows.length}
              onClick={() => void save(format)}
            >
              Export {format.toUpperCase()}
            </Action>
          ))}
        </div>
      }
      footer="Latest and peak readings in this period can span resets. Shared windows and external activity can affect multiple rows. These percentages cannot be attributed to individual models."
    >
      {error && <p className="text-warning">{error}</p>}
      {coverage && <p className="px-4 py-2 text-caption text-fg-muted">{coverage}</p>}
      <ResponseTimes received={data.received} names={names} />
      {data.truncated && <p className="text-warning">Only the first 1,000 windows per machine are shown.</p>}
      {!data.rows.length ? (
        <Row title="No quota readings in this period" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-body tabular-nums">
            <thead className="text-caption text-fg-muted">
              <tr>
                {["Account", "Window", "Latest", "Peak", "Last reading", "Reset"].map((label) => (
                  <th key={label} className="px-4 py-3 font-medium">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr
                  key={JSON.stringify([r.machine, r.harness, r.account, r.plan, r.window, r.minutes])}
                  className="border-border border-t"
                >
                  <td className="px-4 py-3">
                    {r.account || "Default login"} · {r.harness}
                    <div className="text-caption text-fg-muted">{names[r.machine] ?? r.machine}</div>
                  </td>
                  <td className="px-4 py-3">
                    {r.window}
                    <div className="text-caption text-fg-muted">
                      {r.plan ?? "Unknown plan"}
                      {r.minutes !== null && ` · ${r.minutes.toLocaleString()} min`}
                    </div>
                  </td>
                  <td className="px-4 py-3">{r.latest_percent}%</td>
                  <td className="px-4 py-3">{r.peak_percent === null ? "—" : `${r.peak_percent}%`}</td>
                  <td className="px-4 py-3">
                    {new Date(r.source_unix === null ? r.recorded_at : r.source_unix * 1000).toLocaleString()}
                    {r.source_unix === null && <div className="text-caption text-fg-muted">Store time</div>}
                  </td>
                  <td className="px-4 py-3">
                    {r.reset_unix === null ? "—" : new Date(r.reset_unix * 1000).toLocaleString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Group>
  );
}
