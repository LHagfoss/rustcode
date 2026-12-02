/**
 * The thread's working rates as the Thread info panel shows them: how fast the
 * model wrote, what its prompts were, and how much of them its cache saved. The
 * speed comes from the finished turns that have a timeline of their own
 * (`lib/trace.ts`), so a test run or an approval is not counted as writing
 * time; the prompt and the cache share come from what the thread reported for
 * the whole of it, so a thread replayed from history keeps them. The rules live
 * here so the tests drive them directly.
 */

/** One finished turn's share of the writing speed. */
export interface TimedTurn {
  /** The output tokens the turn reported; absent when the harness reported none. */
  outputTokens?: number;
  /** How long the turn's model calls ran, in all. */
  modelMs: number;
}

/** What the thread reported for all of it, as `SessionUsage` holds it. */
export interface ThreadUsage {
  inputTokens?: number;
  cachedTokens?: number;
}

/** What a thread's turns add up to. */
export interface ThreadRates {
  /** Output tokens the model wrote per second of model time. */
  perSecond?: number;
  /** The timed turns the speed stands on, and what they wrote and ran for. */
  turns: number;
  outputTokens: number;
  modelMs: number;
  /** Input tokens an average turn read, cached included. */
  promptPerTurn?: number;
  /** The share of that input the harness served from its cache, 0–1. */
  cacheShare?: number;
}

/**
 * A thread's rates: the output tokens of every timed turn that reported some
 * over the time its model calls took together, so a short turn does not count
 * as much as a long one, and a turn that reported no tokens is in neither half
 * of that average rather than dragging it down. A harness that reported no cache
 * keeps `cacheShare` absent instead of guessing zero.
 */
export function threadRates(
  timed: readonly TimedTurn[],
  usage: ThreadUsage | undefined,
  finishedTurns: number,
): ThreadRates {
  let outputTokens = 0;
  let modelMs = 0;
  let counted = 0;
  for (const turn of timed) {
    if (!turn.outputTokens || turn.outputTokens <= 0 || turn.modelMs <= 0) continue;
    counted++;
    outputTokens += turn.outputTokens;
    modelMs += turn.modelMs;
  }
  const input = usage?.inputTokens;
  const cached = usage?.cachedTokens;
  return {
    perSecond: outputTokens > 0 && modelMs > 0 ? (outputTokens * 1000) / modelMs : undefined,
    turns: counted,
    outputTokens,
    modelMs,
    promptPerTurn: input !== undefined && finishedTurns > 0 ? input / finishedTurns : undefined,
    cacheShare: input !== undefined && cached !== undefined && input > 0 ? cached / input : undefined,
  };
}

/**
 * A writing speed as a stat reads it: `142`, `8.4`, and `–` when nothing
 * reported one. The unit is the cell's own, so a wide number keeps its room.
 */
export function rateValue(perSecond: number | undefined): string {
  if (perSecond === undefined || !Number.isFinite(perSecond) || perSecond <= 0) return "–";
  return String(perSecond >= 10 ? Math.round(perSecond) : Math.round(perSecond * 10) / 10);
}

/**
 * How many of the thread's newest turns the speed is read from: a thread with
 * hundreds of turns does not need its oldest ones traced again for a headline.
 */
export const RATE_TURNS = 40;
