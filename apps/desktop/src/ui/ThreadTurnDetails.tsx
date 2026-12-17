import { useState } from "react";
import { arr, type Json, num, obj, str } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { formatCost } from "../state/pricing";
import { formatDuration } from "../state/threadFormat";
import { splitThreadKey } from "../state/threadKeys";
import { Action, Loading, useEngineData } from "./settingsKit";

type TurnSchema = 25 | 26 | 27 | 28;

export function threadTurnsSql(id: string, before?: string, schema: TurnSchema = 28) {
  const events = schema >= 27;
  const quote = (s: string) => s.replaceAll("'", "''");
  return `SELECT started_at, harness, model, requested_model, effort, requested_service_tier,
 status, duration_ms, tool_calls, input_tokens, cached_tokens, cache_write_tokens,
 output_tokens, reasoning_tokens, cost_usd${schema >= 28 ? ", reported_total_tokens, session_total_tokens, session_reasoning_tokens" : ""}${schema >= 26 ? ", cost_usd_source, observed_cost_amount, observed_cost_currency" : ""}${events ? ", observed_http_retries, observed_stream_retries, observed_compactions" : ""} FROM turns
 ${events ? "JOIN (SELECT turn_id, observed_http_retries, observed_stream_retries, observed_compactions FROM turn_activity) activity ON activity.turn_id = turns.id" : ""}
 WHERE thread_id = '${quote(id)}'${before ? ` AND started_at < '${quote(before)}'` : ""} ORDER BY started_at DESC`;
}

export function parseTurnDetails(value: Json) {
  const data = obj(value);
  const rows = arr(data?.rows).map((entry) => {
    const r = obj(entry);
    const start = str(r?.started_at);
    if (!start) throw new Error("Missing turn start time");
    return {
      start,
      harness: str(r?.harness),
      model: str(r?.model),
      requested: str(r?.requested_model),
      effort: str(r?.effort),
      tier: str(r?.requested_service_tier),
      status: str(r?.status),
      ms: num(r?.duration_ms),
      tools: num(r?.tool_calls),
      http: num(r?.observed_http_retries),
      stream: num(r?.observed_stream_retries),
      compactions: num(r?.observed_compactions),
      input: num(r?.input_tokens),
      cached: num(r?.cached_tokens),
      writes: num(r?.cache_write_tokens),
      output: num(r?.output_tokens),
      reasoning: num(r?.reasoning_tokens),
      promptTotal: num(r?.reported_total_tokens),
      sessionTotal: num(r?.session_total_tokens),
      sessionReasoning: num(r?.session_reasoning_tokens),
      cost: num(r?.cost_usd),
      source: str(r?.cost_usd_source),
      sessionAmount: num(r?.observed_cost_amount),
      currency: str(r?.observed_cost_currency),
    };
  });
  return { rows, truncated: data?.truncated === true };
}
const count = (n: number | undefined) => n?.toLocaleString() ?? "—";

function useTurnPage(
  host: string,
  id: string,
  before: string | undefined,
  schema: TurnSchema,
  skip: boolean,
) {
  return useEngineData(
    Method.dataQuery,
    parseTurnDetails,
    { sql: threadTurnsSql(id, before, schema), limit: 5 },
    { hosts: [host], combine: (parts) => parts[0]!.data, skip },
  );
}

export function ThreadTurnDetails({ thread }: { thread: string }) {
  const { host, id } = splitThreadKey(thread);
  const [pages, setPages] = useState<string[]>([]);
  const before = pages.at(-1);
  const current = useTurnPage(host, id, before, 28, false);
  const noTotals = !current.data && !!current.error;
  const activity = useTurnPage(host, id, before, 27, !noTotals);
  const fallback = noTotals && !activity.data && !!activity.error;
  const readings = useTurnPage(host, id, before, 26, !fallback);
  const legacy = fallback && !readings.data && !!readings.error;
  const basic = useTurnPage(host, id, before, 25, !legacy);
  const { data, error, reload } = legacy ? basic : fallback ? readings : noTotals ? activity : current;
  if (!data) return <Loading error={error} onRetry={() => void reload()} />;
  const last = data.rows.at(-1)?.start;
  return (
    <div className="bg-fill px-4 py-3 text-left text-caption">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">Own turns · newest first</span>
        <div className="flex gap-2">
          {pages.length > 0 && (
            <Action size="sm" onClick={() => setPages((p) => p.slice(0, -1))}>
              Newer
            </Action>
          )}
          {data.truncated && last && (
            <Action size="sm" onClick={() => setPages((p) => [...p, last])}>
              Older
            </Action>
          )}
          <Action size="sm" onClick={() => void reload()}>
            Refresh turns
          </Action>
        </div>
      </div>
      {noTotals && <p className="text-warning">Provider token totals are unavailable on this machine.</p>}
      {fallback && (
        <p className="text-warning">Retry and compaction counts are unavailable on this machine.</p>
      )}
      {legacy && (
        <p className="text-warning">Cost sources and session readings are unavailable on this machine.</p>
      )}
      {error && <p className="text-warning">{error}</p>}
      {!data.rows.length ? (
        <p>No recorded turns for this thread.</p>
      ) : (
        <table className="w-full text-left tabular-nums">
          <thead className="text-fg-muted">
            <tr>
              {[
                "Started",
                "Model · effort",
                "Input",
                "Output",
                "Time",
                ...(!fallback ? ["Observed events"] : []),
                "Reported cost",
              ].map((label) => (
                <th key={label} scope="col" className="py-2 font-medium">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => (
              <tr key={r.start} className="border-border border-t">
                <td className="py-2 pr-2">
                  {new Date(r.start).toLocaleString()}
                  <div className="text-fg-muted">{r.status || "—"}</div>
                </td>
                <td className="py-2 pr-2">
                  {r.model || "—"} · {r.effort || "—"}
                  <div className="text-fg-muted">
                    {r.harness || "—"} · Tier {r.tier || "—"}
                  </div>
                  {r.promptTotal !== undefined && <div>Turn tokens {count(r.promptTotal)}</div>}
                  {r.sessionTotal !== undefined && <div>Session tokens {count(r.sessionTotal)}</div>}
                  {r.sessionReasoning !== undefined && (
                    <div>Session reasoning {count(r.sessionReasoning)}</div>
                  )}
                  {r.requested && r.requested !== r.model && <div>Requested {r.requested}</div>}
                </td>
                <td className="py-2 pr-2">
                  {count(r.input)}
                  <div className="text-fg-muted">
                    Cached {count(r.cached)}
                    <br />
                    Writes {count(r.writes)}
                  </div>
                </td>
                <td className="py-2 pr-2">
                  {count(r.output)}
                  <div className="text-fg-muted">Reasoning {count(r.reasoning)}</div>
                </td>
                <td className="py-2 pr-2">
                  {r.ms === undefined ? "—" : formatDuration(r.ms)}
                  <div className="text-fg-muted">Tools {count(r.tools)}</div>
                </td>
                {!fallback && (
                  <td className="py-2 pr-2">
                    HTTP retries {count(r.http)}
                    <div className="text-fg-muted">
                      Stream retries {count(r.stream)}
                      <br />
                      Compactions {count(r.compactions)}
                    </div>
                  </td>
                )}
                <td className="py-2">
                  {r.cost === undefined ? "—" : formatCost(r.cost)}
                  {r.cost !== undefined && (
                    <div className="text-fg-muted">
                      {r.source === "usage_update"
                        ? "Usage update"
                        : r.source === "harness_log"
                          ? "Harness log"
                          : "Source unknown"}
                    </div>
                  )}
                  {r.sessionAmount !== undefined && r.currency && (
                    <div>
                      Session {r.sessionAmount.toLocaleString(undefined, { maximumSignificantDigits: 15 })}{" "}
                      {r.currency}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="text-fg-muted">
        Thread totals can include delegates and estimated costs. These rows exclude delegates. Tier is
        requested. Session readings are cumulative and may reset. Do not add them across turns. Harness costs
        may differ from charges. Cache and reasoning counts can overlap input and output. A dash means
        unavailable.
        {!fallback &&
          " Events are recorded during the turn. Zero means none recorded. Retry types can overlap."}
      </p>
    </div>
  );
}
