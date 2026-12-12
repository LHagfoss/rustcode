/** Why the chat does not yet show the opened thread's own content. */
export type ReadinessGap = "not-loaded" | "not-shown" | "other-thread" | "no-rows";

/** What the page sees while an open is pending: the store's phase, and the transcript it draws. */
export interface OpenSnapshot {
  thread: string;
  phase?: string;
  shown?: string;
  rows: number;
  items: number;
}

/** As many rendered rows as a thread's content is proved by; a shorter thread is proved by all of its rows. */
export const ROWS_THAT_PROVE_CONTENT = 4;

export type Readiness = { ready: true } | { ready: false; why: ReadinessGap };

export type OpenOutcome =
  | { ready: true; ms: number }
  | { ready: false; ms: number; why: ReadinessGap; seen: OpenSnapshot };

/**
 * Loaded is not enough: the transcript on screen must belong to the thread that was asked for,
 * and must have drawn rows for it. A thread holding no items never proves it, so an empty
 * history reads as unmeasured rather than as an instant open.
 */
export function openReadiness(s: OpenSnapshot): Readiness {
  if (s.phase !== "loaded") return { ready: false, why: "not-loaded" };
  if (s.shown === undefined) return { ready: false, why: "not-shown" };
  if (s.shown !== s.thread) return { ready: false, why: "other-thread" };
  const proved = s.rows >= Math.min(s.items, ROWS_THAT_PROVE_CONTENT) && s.rows > 0;
  return proved ? { ready: true } : { ready: false, why: "no-rows" };
}

/**
 * `toContentMs` as the run reports it: the wait's own elapsed time when it finished ready, and
 * otherwise text that no threshold can read as a fast open, whatever the wait was cut short at.
 */
export function toContent(outcome: OpenOutcome): number | string {
  return outcome.ready
    ? outcome.ms
    : `>${Math.round(outcome.ms)} (${outcome.why}: ${gapDetail(outcome.seen)})`;
}

function gapDetail(s: OpenSnapshot): string {
  return `phase ${s.phase ?? "none"}, rows ${s.rows}, items ${s.items}, shown ${s.shown ?? "none"}`;
}

/** A replay with no lines leaves `perf-real` empty, so there is nothing to open and nothing to time. */
export const hasReplayLines = (lines: readonly string[]): boolean => lines.some((line) => line.trim() !== "");
