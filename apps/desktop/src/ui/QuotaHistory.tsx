import { useState } from "react";
import { arr, type Json, num, obj, str } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { QuotaPlan } from "./QuotaPlan";
import { Action, Group, Loading, Row, useEngineData } from "./settingsKit";

function windowLength(minutes: number) {
  if (minutes % 1440 === 0) return `${minutes / 1440} d`;
  if (minutes % 60 === 0) return `${minutes / 60} h`;
  return `${minutes} min`;
}

export function quotaHistorySql(before?: number, intervals = false): string {
  const where =
    before !== undefined && Number.isSafeInteger(before) && before > 0 ? ` WHERE id < ${before}` : "";
  if (intervals)
    return `SELECT id, interval_end AS recorded_at, interval_start, harness, account, plan, window_label, used_percent, previous_used, window_minutes, resets_at, increase_points, threads_starting_turns FROM quota_intervals${where} ORDER BY id DESC`;
  return `SELECT id, recorded_at, source_as_of, harness, account, plan, window_label, used_percent, window_minutes, resets_at FROM quota_observations${where} ORDER BY id DESC`;
}

interface Observation {
  id: number;
  recordedAt: string;
  sourceAt?: number;
  start?: string;
  previous?: number;
  increase?: number;
  threads?: number;
  harness: string;
  account: string;
  plan?: string;
  window: string;
  used: number;
  peak?: number;
  minutes?: number;
  resetsAt?: number;
}

interface History {
  rows: Observation[];
  truncated: boolean;
}

export function parseQuotaHistory(value: Json): History {
  const root = obj(value);
  return {
    rows: arr(root?.rows).flatMap((entry) => {
      const row = obj(entry);
      const id = num(row?.id);
      const recordedAt = str(row?.recorded_at);
      const harness = str(row?.harness);
      const window = str(row?.window_label);
      const used = num(row?.used_percent);
      if (
        id === undefined ||
        !Number.isSafeInteger(id) ||
        id < 1 ||
        !recordedAt ||
        !harness ||
        !window ||
        used === undefined
      )
        return [];
      return [
        {
          id,
          recordedAt,
          start: str(row?.interval_start),
          previous: num(row?.previous_used),
          increase: num(row?.increase_points),
          threads: num(row?.threads_starting_turns),
          sourceAt: num(row?.source_as_of),
          harness,
          account: str(row?.account) ?? "",
          plan: str(row?.plan),
          window,
          used,
          peak: num(row?.peak_percent),
          minutes: num(row?.window_minutes),
          resetsAt: num(row?.resets_at),
        },
      ];
    }),
    truncated: root?.truncated === true,
  };
}

function date(value: number | string | undefined): string {
  if (value === undefined) return "Not reported";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? "Unknown" : parsed.toLocaleString();
}

export function QuotaHistory() {
  const [intervals, setIntervals] = useState(false);
  const [editing, setEditing] = useState<Observation>();
  const [pages, setPages] = useState<number[]>([]);
  const history = useEngineData(Method.dataQuery, parseQuotaHistory, {
    sql: quotaHistorySql(pages.at(-1), intervals),
    limit: 50,
  });
  return (
    <Group
      title="Quota history"
      intro="This computer only"
      action={
        <div className="flex flex-wrap gap-2">
          <Action
            size="sm"
            aria-pressed={intervals}
            onClick={() => {
              setIntervals(!intervals);
              setPages([]);
              setEditing(undefined);
            }}
          >
            {intervals ? "Show readings" : "Show intervals"}
          </Action>
          <Action size="sm" onClick={() => void history.reload()}>
            Refresh history
          </Action>
        </div>
      }
      footer={
        intervals
          ? "Intervals use provider times when available and local recording times otherwise. Threads shows how many threads started turns on this account. Changes are in percentage points. External activity can affect usage. A dash means the change or count is unknown."
          : "These are changes reported for an account window, not quota used by a particular thread. External activity and concurrent threads may contribute. Open Plan details to record current pricing and pool sharing manually. Clear the fields and choose Unknown to remove them."
      }
    >
      {editing && <QuotaPlan key={editing.id} row={editing} close={() => setEditing(undefined)} />}
      {!history.data ? (
        <Loading error={history.error} onRetry={() => void history.reload()} />
      ) : history.data.rows.length ? (
        <div className="@container">
          <p className="px-3 py-1 text-caption text-fg-muted rc-quota-scroll-hint">
            Scroll horizontally for more columns
          </p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[700px] text-left text-body">
              <thead className="text-caption text-fg-muted">
                <tr>
                  {(intervals
                    ? ["From", "To", "Account", "Window", "Used", "Resets", "Threads"]
                    : ["Recorded", "Account", "Window", "Used", "Resets", "Source read"]
                  ).map((label) => (
                    <th key={label} scope="col" className="px-4 py-3 font-medium">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {history.data.rows.map((row) => (
                  <tr key={row.id} className="border-border border-t">
                    <td className="px-4 py-3">{date(intervals ? row.start : row.recordedAt)}</td>
                    {intervals && <td className="px-4 py-3">{date(row.recordedAt)}</td>}
                    <td className="px-4 py-3">
                      {row.account || "Default login"}
                      <div className="text-caption text-fg-muted">
                        {row.harness}
                        {row.plan ? ` · ${row.plan}` : ""}
                      </div>
                      <Action quiet className="-ml-2.5" size="sm" onClick={() => setEditing(row)}>
                        Plan details
                      </Action>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">
                      {row.window}
                      {row.minutes !== undefined && ` · ${windowLength(row.minutes)}`}
                    </td>
                    <td className="px-4 py-3 tabular-nums">
                      <span className="whitespace-nowrap">
                        {intervals && row.previous !== undefined && (
                          <span className="text-fg-muted">{row.previous.toLocaleString()}% → </span>
                        )}
                        {row.used.toLocaleString()}% used
                      </span>
                      {intervals && (
                        <>
                          <div className="my-1 h-1 overflow-hidden rounded-full bg-fill-strong">
                            <div className="h-full bg-accent" style={{ width: `${row.used}%` }} />
                          </div>
                          <div className="whitespace-nowrap text-caption text-fg-muted">
                            {row.increase === undefined ? "—" : `+${row.increase.toLocaleString()} pp`}
                          </div>
                        </>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {date(row.resetsAt === undefined ? undefined : row.resetsAt * 1000)}
                    </td>
                    <td className="px-4 py-3 tabular-nums">
                      {intervals
                        ? (row.threads ?? "—")
                        : date(row.sourceAt === undefined ? undefined : row.sourceAt * 1000)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <Row
          title={intervals ? "No intervals recorded" : "No quota changes recorded"}
          subtitle={
            intervals
              ? "An interval needs two readings at different times for the same account window."
              : "History starts when a supported provider reports a usage window on this computer."
          }
        />
      )}
      {history.data && (pages.length > 0 || history.data.truncated) && (
        <div className="flex justify-end gap-2 px-4 py-3">
          {pages.length > 0 && (
            <Action size="sm" onClick={() => setPages((current) => current.slice(0, -1))}>
              Newer
            </Action>
          )}
          {history.data.truncated && (
            <Action
              size="sm"
              onClick={() => {
                const last = history.data?.rows.at(-1);
                if (last) setPages((current) => [...current, last.id]);
              }}
            >
              Older
            </Action>
          )}
        </div>
      )}
      {history.data && history.error && (
        <p className="px-4 py-2 text-caption text-warning">Could not refresh history: {history.error}</p>
      )}
    </Group>
  );
}
