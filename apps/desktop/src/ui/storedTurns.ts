import { useEffect, useState } from "react";
import { Method } from "../acp/types";
import type { TraceUsage } from "../lib/trace";
import { rowTokens } from "../lib/trace";
import { splitThreadKey } from "../state/threadKeys";
import { connectionFor } from "../state/threadMachines";
import type { TurnEntry } from "./overview";

/** One turn the engine recorded in its data store: when it began, how long it ran, what it cost and used. */
export interface StoredTurn {
  startedAt: number;
  durationMs?: number;
  cost?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  /** How long its model calls ran: the turn less its tool calls, when the engine measured them. */
  modelMs?: number;
}

/**
 * How far before its message a stored turn may begin and still be that message's: the engine
 * stamps the turn and the message a moment apart.
 */
const START_SLACK_MS = 5_000;

const STORED_TURN_ROWS = 1_000;

const NO_STORED_TURNS: readonly StoredTurn[] = [];

/** The thread's recorded turns, oldest first. */
export function storedTurnsSql(threadId: string): string {
  const id = threadId.replaceAll("'", "''");
  return `SELECT started_at, duration_ms, cost_usd, input_tokens, output_tokens, cached_tokens, model_time_ms FROM turns WHERE thread_id = '${id}' ORDER BY started_at`;
}

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** The rows of a `_rustcode/data/query` answer for {@link storedTurnsSql}. */
export function parseStoredTurns(answer: unknown): StoredTurn[] {
  const rows = (answer as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows)) return [];
  const turns: StoredTurn[] = [];
  for (const row of rows) {
    const record = row as Record<string, unknown> | null;
    const startedAt = typeof record?.started_at === "string" ? Date.parse(record.started_at) : Number.NaN;
    if (!Number.isFinite(startedAt)) continue;
    turns.push({
      startedAt,
      durationMs: finite(record?.duration_ms),
      cost: finite(record?.cost_usd),
      inputTokens: finite(record?.input_tokens),
      outputTokens: finite(record?.output_tokens),
      cachedTokens: finite(record?.cached_tokens),
      modelMs: finite(record?.model_time_ms),
    });
  }
  return turns.sort((a, b) => a.startedAt - b.startedAt);
}

type StoredSum = { durationMs?: number; modelMs?: number; counts: TraceUsage };

const plus = (sum: number | undefined, value: number | undefined) =>
  value === undefined ? sum : (sum ?? 0) + value;

/**
 * Fills in the time, cost, tokens and model time of turns the app did not watch run (a replay after
 * a restart, or an old thread opened again) from the turns the engine stored, so a harness that
 * prices nothing still gets an estimate and a speed. A stored turn belongs to the last turn whose
 * message was sent before it began; several (a steer, a retry) add up. What the app measured itself
 * is kept.
 */
export function withStoredTurns(entries: readonly TurnEntry[], stored: readonly StoredTurn[]): TurnEntry[] {
  if (stored.length === 0) return [...entries];
  const found = new Map<number, StoredSum>();
  for (const turn of stored) {
    let owner = -1;
    for (let i = 0; i < entries.length; i++) {
      const at = entries[i]!.promptAt;
      if (at !== undefined && at <= turn.startedAt + START_SLACK_MS) owner = i;
    }
    if (owner < 0) continue;
    const sum = found.get(owner) ?? { counts: {} };
    sum.durationMs = plus(sum.durationMs, turn.durationMs);
    sum.modelMs = plus(sum.modelMs, turn.modelMs);
    sum.counts = {
      inputTokens: plus(sum.counts.inputTokens, turn.inputTokens),
      outputTokens: plus(sum.counts.outputTokens, turn.outputTokens),
      cachedTokens: plus(sum.counts.cachedTokens, turn.cachedTokens),
      cost: plus(sum.counts.cost, turn.cost),
    };
    found.set(owner, sum);
  }
  return entries.map((entry, i) => {
    const sum = found.get(i);
    if (!sum) return entry;
    const counts = entry.counts ?? (rowTokens(sum.counts) === undefined ? undefined : sum.counts);
    return {
      ...entry,
      elapsedMs: entry.elapsedMs ?? sum.durationMs,
      cost: entry.cost ?? sum.counts.cost,
      tokens: entry.tokens ?? rowTokens(sum.counts),
      counts,
      modelMs: entry.modelMs ?? sum.modelMs,
    };
  });
}

/**
 * The turns a thread's engine stored, read again whenever another turn settles. An engine that
 * cannot answer leaves the list empty: the rows then show what the transcript knows.
 */
export function useStoredTurns(threadKey: string | undefined, settled: number): readonly StoredTurn[] {
  const [stored, setStored] = useState<{ key: string; rows: readonly StoredTurn[] } | null>(null);
  useEffect(() => {
    if (!threadKey || settled === 0) return;
    const { host, id } = splitThreadKey(threadKey);
    const conn = connectionFor(host);
    if (!conn) return;
    let live = true;
    conn
      .request(Method.dataQuery, { sql: storedTurnsSql(id), limit: STORED_TURN_ROWS }, 10_000)
      .then((answer) => {
        if (live) setStored({ key: threadKey, rows: parseStoredTurns(answer) });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [threadKey, settled]);
  return stored && stored.key === threadKey ? stored.rows : NO_STORED_TURNS;
}
