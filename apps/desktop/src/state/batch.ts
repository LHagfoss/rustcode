// Coalescing for the store. The engine sends one line per streamed chunk (and
// thousands while a thread replays); folding each one into the store and
// notifying every subscriber per line made React render per line. Lines are
// queued and applied once per frame inside `batch`, where state still updates
// at once (so `getState()` stays exact) but subscribers hear about it once.

import type { StoreApi } from "zustand";

type Listener<T> = (state: T, previous: T) => void;

export interface Batcher<T> {
  /** Called from the store's creator with its api, so subscribers can be deferred. Returns `{}` to spread. */
  attach: (store: StoreApi<T>) => Record<string, never>;
  /** Run `fn`; subscribers hear about every change it made once, at the end. */
  batch: (fn: () => void) => void;
  /** Whether a batch is currently deferring subscriber notifications. */
  inBatch: () => boolean;
}

export function createBatcher<T>(): Batcher<T> {
  let depth = 0;
  let api: StoreApi<T> | null = null;
  // The store's own subscribers, called by one subscription on the store, so a
  // change inside a batch costs one check however many components listen.
  const listeners = new Set<Listener<T>>();
  /** The state before the batch's first change; null when the batch changed nothing yet. */
  let before: { state: T } | null = null;

  const flush = () => {
    if (!api || !before) return;
    const previous = before.state;
    before = null;
    const state = api.getState();
    if (state === previous) return;
    for (const listener of listeners) listener(state, previous);
  };

  return {
    attach: (store) => {
      api = store;
      store.subscribe((state, previous) => {
        if (depth > 0) {
          before ??= { state: previous };
          return;
        }
        for (const listener of listeners) listener(state, previous);
      });
      store.subscribe = (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      };
      return {};
    },
    batch: (fn) => {
      depth++;
      try {
        fn();
      } finally {
        depth--;
        if (depth === 0) flush();
      }
    },
    inBatch: () => depth > 0,
  };
}

/** Items a queue may hold back: at most one `apply` per `ms` while every queued item `canWait`. */
export type Pace<T> = { ms: number; canWait: (item: T) => boolean };

/**
 * How long a queue whose last `apply` was `sinceLastMs` ago still waits: nothing once an item that
 * cannot wait is queued, else the rest of the pace.
 */
export function paceDelay(sinceLastMs: number, paceMs: number, allCanWait: boolean): number {
  if (!allCanWait) return 0;
  return Math.max(0, paceMs - sinceLastMs);
}

/**
 * Queues items and hands them to `apply` together: on the next animation frame
 * while the page is visible (so a frame renders once however many arrive), else
 * after `hiddenMs` (frames do not run in a hidden window). With `maxItems`, it
 * keeps only the newest queued items. With `pace`, frames whose items can all
 * wait are applied together once per `pace.ms`: a replay nobody watches row by
 * row then costs a few renders instead of one per frame.
 */
export function frameQueue<T>(
  apply: (items: T[]) => void,
  hiddenMs = 16,
  maxItems = Number.POSITIVE_INFINITY,
  pace?: Pace<T>,
): { push: (item: T) => void; flush: () => void } {
  let queue: T[] = [];
  let scheduled = false;
  let allCanWait = true;
  let lastFlush = Number.NEGATIVE_INFINITY;
  let held: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    scheduled = false;
    clearTimeout(held);
    held = undefined;
    if (!queue.length) return;
    const items = queue;
    queue = [];
    allCanWait = true;
    lastFlush = performance.now();
    apply(items);
  };
  const frame = () => {
    if (!scheduled || held !== undefined) return;
    const wait = pace ? paceDelay(performance.now() - lastFlush, pace.ms, allCanWait) : 0;
    if (wait > 0) held = setTimeout(flush, wait);
    else flush();
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    if (typeof document === "undefined") {
      queueMicrotask(flush); // Tests and workers: no frames to wait for.
      return;
    }
    if (document.visibilityState === "visible" && typeof requestAnimationFrame === "function") {
      // rAF alone stalls if the page hides before it fires; the timer is the backstop.
      const timer = setTimeout(frame, 100);
      requestAnimationFrame(() => {
        clearTimeout(timer);
        frame();
      });
    } else setTimeout(flush, hiddenMs);
  };
  return {
    push: (item) => {
      queue.push(item);
      if (queue.length > maxItems) queue.splice(0, queue.length - maxItems);
      if (pace && allCanWait && !pace.canWait(item)) {
        allCanWait = false;
        if (held !== undefined) flush();
      }
      schedule();
    },
    flush,
  };
}
