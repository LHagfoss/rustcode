import { motionAllowed } from "./sendFlight";

/** Default snappy cubic-bezier matching `--ease-snappy` in index.css. */
export const MOTION_EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";

/** Duration for immediate tactile feedback on send, steer, cancel, and live state transitions. */
export const FEEDBACK_MS = 120;

/** Duration for subtle arrival of newly appearing chat items. */
export const ARRIVAL_MS = 220;

/** Maximum age for a live item timestamp to be considered newly arrived rather than restored history. */
export const ARRIVAL_WINDOW_MS = 2_000;

/** Reads `--ease-snappy` from computed styles when available, falling back to `MOTION_EASE`. */
export function snappyEasing(el: Element | null): string {
  if (!el || typeof getComputedStyle !== "function") return MOTION_EASE;
  const value = getComputedStyle(el).getPropertyValue("--ease-snappy").trim();
  return value || MOTION_EASE;
}

/** Bounded once-per-id tracker so chat items animate at most once and never replay on remount. */
export interface OnceLog {
  claim(id: string | undefined): boolean;
  seed(ids: Iterable<string>): void;
  has(id: string): boolean;
  clear(): void;
}

export function createOnceLog(limit = 500): OnceLog {
  const seen = new Set<string>();
  const add = (id: string) => {
    seen.add(id);
    if (seen.size > limit) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  };
  return {
    claim(id) {
      if (!id || seen.has(id)) return false;
      add(id);
      return true;
    },
    seed(ids) {
      for (const id of ids) {
        if (id) add(id);
      }
    },
    has(id) {
      return seen.has(id);
    },
    clear() {
      seen.clear();
    },
  };
}

/** Shared arrival log for live chat rows (tool calls, thoughts, queued items, working headers). */
export const chatArrivals = createOnceLog(1_000);

/** Computes newly arrived ids for a list in a committed layout effect without mutating during render. */
export function diffArrivals(
  seen: ReadonlySet<string> | null,
  ids: readonly string[],
): { nextSeen: Set<string>; arrived: string[] } {
  const nextSeen = seen ? new Set(seen) : new Set<string>();
  if (seen === null) {
    for (const id of ids) nextSeen.add(id);
    return { nextSeen, arrived: [] };
  }
  const arrived: string[] = [];
  for (const id of ids) {
    if (!nextSeen.has(id)) {
      nextSeen.add(id);
      arrived.push(id);
    }
  }
  return { nextSeen, arrived };
}

/** Whether `at` is recent enough to be a live arrival rather than replayed history. */
export function isFreshTimestamp(
  at: number | undefined,
  now = Date.now(),
  windowMs = ARRIVAL_WINDOW_MS,
): boolean {
  if (at === undefined) return false;
  const age = now - at;
  return age >= -1_000 && age <= windowMs;
}

/** Whether a queued message row is a fresh live arrival that has not animated yet. */
export function shouldAnimateQueuedRow(
  item: { id: string; queuedAt?: number },
  held: boolean,
  checking: boolean,
  log: OnceLog = chatArrivals,
  now = Date.now(),
): boolean {
  if (held || checking) return false;
  if (!isFreshTimestamp(item.queuedAt, now)) return false;
  return log.claim(`queued:${item.id}`);
}

/** Immediate 120ms feedback pulse for send, queue, steer, and cancel actions. */
export function animateActionFeedback(el: HTMLElement | null): Animation | null {
  if (!el || typeof el.animate !== "function") return null;
  const keyframes: Keyframe[] = motionAllowed()
    ? [
        { transform: "scale(0.92)", opacity: 0.82 },
        { transform: "none", opacity: 1 },
      ]
    : [{ opacity: 0.72 }, { opacity: 1 }];
  return el.animate(keyframes, {
    duration: FEEDBACK_MS,
    easing: snappyEasing(el),
  });
}

/** Subtle entrance for a genuinely new live chat item. */
export function animateArrival(el: HTMLElement | null, slidePx = 4): Animation | null {
  if (!el || typeof el.animate !== "function") return null;
  const keyframes: Keyframe[] = motionAllowed()
    ? [
        { opacity: 0, transform: `translateY(${slidePx}px)` },
        { opacity: 1, transform: "none" },
      ]
    : [{ opacity: 0 }, { opacity: 1 }];
  return el.animate(keyframes, {
    duration: motionAllowed() ? ARRIVAL_MS : FEEDBACK_MS,
    easing: snappyEasing(el),
  });
}

/** Subtle 120ms opacity settle when a mounted element transitions state. */
export function animateStateChange(el: HTMLElement | null): Animation | null {
  if (!el || typeof el.animate !== "function") return null;
  return el.animate([{ opacity: 0.45 }, { opacity: 1 }], {
    duration: FEEDBACK_MS,
    easing: snappyEasing(el),
  });
}
