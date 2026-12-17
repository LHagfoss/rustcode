import { useState } from "react";
import { arr, type Json, num, obj, str } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { QuotaPlan } from "./QuotaPlan";
import { Action, Group, Loading, Row, useEngineData } from "./settingsKit";

export function quotaHistorySql(before?: number): string {
  const where =
    before !== undefined && Number.isSafeInteger(before) && before > 0 ? ` WHERE id < ${before}` : "";
  return `SELECT id, recorded_at, source_as_of, harness, account, plan, window_label, used_percent, window_minutes, resets_at FROM quota_observations${where} ORDER BY id DESC`;
}

interface Observation {
  id: number;
  recordedAt: string;
  sourceAt?: number;
  harness: string;
  account: string;
  plan?: string;
  window: string;
  used: number;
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
          sourceAt: num(row?.source_as_of),
          harness,
          account: str(row?.account) ?? "",
          plan: str(row?.plan),
          window,
          used,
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
  const [editing, setEditing] = useState<Observation>();
  const [pages, setPages] = useState<number[]>([]);
  const history = useEngineData(Method.dataQuery, parseQuotaHistory, {
    sql: quotaHistorySql(pages.at(-1)),
    limit: 50,
  });
  return (
    <Group
      title="Quota history · This computer"
      action={
        <Action size="sm" onClick={() => void history.reload()}>
          Refresh history
        </Action>
      }
      footer="These are changes reported for an account window, not quota used by a particular thread. External activity and concurrent threads may contribute. Open Plan details to record current pricing and pool sharing manually. Clear the fields and choose Unknown to remove them."
    >
      {editing && <QuotaPlan key={editing.id} row={editing} close={() => setEditing(undefined)} />}
      {!history.data ? (
        <Loading error={history.error} onRetry={() => void history.reload()} />
      ) : history.data.rows.length ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[700px] text-left text-body">
            <thead className="text-caption text-fg-muted">
              <tr>
                {["Recorded", "Account", "Window", "Used", "Resets", "Source read"].map((label) => (
                  <th key={label} scope="col" className="px-4 py-3 font-medium">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {history.data.rows.map((row) => (
                <tr key={row.id} className="border-border border-t">
                  <td className="px-4 py-3">{date(row.recordedAt)}</td>
                  <td className="px-4 py-3">
                    {row.account || "Default login"}
                    <div className="text-caption text-fg-muted">
                      {row.harness}
                      {row.plan ? ` · ${row.plan}` : ""}
                    </div>
                    <Action quiet size="sm" onClick={() => setEditing(row)}>
                      Plan details
                    </Action>
                  </td>
                  <td className="px-4 py-3">
                    {row.window}
                    {row.minutes === undefined ? "" : ` · ${row.minutes.toLocaleString()} min`}
                  </td>
                  <td className="px-4 py-3 tabular-nums">{row.used.toLocaleString()}%</td>
                  <td className="px-4 py-3">
                    {date(row.resetsAt === undefined ? undefined : row.resetsAt * 1000)}
                  </td>
                  <td className="px-4 py-3">
                    {date(row.sourceAt === undefined ? undefined : row.sourceAt * 1000)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Row
          title="No quota changes recorded"
          subtitle="History starts when a supported provider reports a usage window on this computer."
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
