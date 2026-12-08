import { useMemo } from "react";
import { buildTrace, workDuration } from "../../lib/trace";
import { turnItemsByEnd } from "../../state/fold";
import { useApp } from "../../state/store";
import type { TranscriptItem } from "../../state/thread";
import { RATE_TURNS, type ThreadRates, type TimedTurn, threadRates } from "../threadRates";
import { traceCalls } from "../traceInput";
import type { ThreadInfo } from "./useThreadInfo";

const NO_ITEMS: TranscriptItem[] = [];

/**
 * A finished turn's timeline never changes again, so its share of the rates is
 * traced once and kept on its footer row: the panel reads a transcript that
 * grows by a chunk at a time, and re-tracing every turn for each chunk is not
 * worth the rates holding still.
 */
const timedTurns = new WeakMap<TranscriptItem, TimedTurn>();

/**
 * A thread's writing speed, prompt size and cache share. The speed needs the
 * model time of each turn: a turn this window watched has a Trace that gives the
 * stretches its model calls ran for (`lib/trace.ts`), and one replayed from
 * history has the model time the engine stored for it.
 */
export function useThreadRates(info: ThreadInfo | undefined): ThreadRates | undefined {
  const items = useApp((s) => (info ? s.threads[info.id]?.items : undefined)) ?? NO_ITEMS;
  const turns = info?.turns;
  const model = info?.rawModel;
  const usage = info?.usage;
  return useMemo(() => {
    if (!turns?.length) return undefined;
    const byEnd = turnItemsByEnd(items);
    const timed: TimedTurn[] = [];
    for (const turn of turns.slice(-RATE_TURNS)) {
      const rows = byEnd[turn.id];
      if (!rows || turn.startedAt === undefined || turn.at === undefined || turn.at <= turn.startedAt) {
        if (turn.modelMs) timed.push({ outputTokens: turn.counts?.outputTokens, modelMs: turn.modelMs });
        continue;
      }
      const footer = rows.at(-1);
      const kept = footer ? timedTurns.get(footer) : undefined;
      if (kept) {
        timed.push(kept);
        continue;
      }
      const trace = buildTrace({
        start: turn.startedAt,
        end: turn.at,
        calls: traceCalls(rows),
        model,
      });
      const rate = {
        outputTokens: turn.counts?.outputTokens,
        modelMs: trace.rows
          .filter((row) => row.kind === "model")
          .reduce((sum, row) => sum + workDuration(row), 0),
      };
      if (footer) timedTurns.set(footer, rate);
      timed.push(rate);
    }
    return threadRates(timed, usage, turns.length);
  }, [items, turns, usage, model]);
}
