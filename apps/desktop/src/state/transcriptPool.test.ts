/** Unit tests for the bounded LRU warm transcript pool. */

import { describe, expect, test } from "bun:test";
import { emptyThread, type ThreadState } from "./thread";
import {
  isWarmableThread,
  MAX_WARM_TRANSCRIPTS,
  nextWarmTranscripts,
  pooledThread,
  type WarmTranscriptPool,
} from "./transcriptPool";

function loaded(id: string): ThreadState {
  return { ...emptyThread(id, "/p"), load: { phase: "loaded" } };
}

function loading(id: string, withShown = false): ThreadState {
  const base = emptyThread(id, "/p");
  return {
    ...base,
    load: { phase: "loading", ...(withShown ? { shown: loaded(id) } : {}) },
  };
}

describe("nextWarmTranscripts", () => {
  test("keeps stable DOM render order while tracking LRU recency", () => {
    const threads = { a: loaded("a"), b: loaded("b"), c: loaded("c") };
    let pool: WarmTranscriptPool = { lru: [], order: [] };
    pool = nextWarmTranscripts(pool, "a", threads);
    pool = nextWarmTranscripts(pool, "b", threads);
    pool = nextWarmTranscripts(pool, "a", threads);
    expect(pool.lru).toEqual(["a", "b"]);
    expect(pool.order).toEqual(["a", "b"]);

    pool = nextWarmTranscripts(pool, "c", threads);
    expect(pool.lru).toEqual(["c", "a", "b"]);
    expect(pool.order).toEqual(["a", "b", "c"]);
  });

  test("evicts the least recently viewed thread past the pool limit", () => {
    const threads = {
      t1: loaded("t1"),
      t2: loaded("t2"),
      t3: loaded("t3"),
      t4: loaded("t4"),
      t5: loaded("t5"),
    };
    let pool: WarmTranscriptPool = { lru: [], order: [] };
    for (const id of ["t1", "t2", "t3", "t4", "t1", "t5"]) {
      pool = nextWarmTranscripts(pool, id, threads, MAX_WARM_TRANSCRIPTS);
    }
    expect(pool.lru).toEqual(["t5", "t1", "t4", "t3"]);
    expect(pool.order).toEqual(["t1", "t3", "t4", "t5"]);
  });

  test("drops threads that were evicted from the store or are loading without fallback content", () => {
    const initial = { a: loaded("a"), b: loaded("b"), c: loading("c", true) };
    let pool: WarmTranscriptPool = { lru: [], order: [] };
    pool = nextWarmTranscripts(pool, "a", initial);
    pool = nextWarmTranscripts(pool, "b", initial);
    pool = nextWarmTranscripts(pool, "c", initial);
    expect(pool.order).toEqual(["a", "b", "c"]);

    const updated = { a: loaded("a"), c: loading("c", false) };
    pool = nextWarmTranscripts(pool, "a", updated);
    expect(pool.lru).toEqual(["a"]);
    expect(pool.order).toEqual(["a"]);
    expect(isWarmableThread(loading("c", false))).toBe(false);
    expect(isWarmableThread(loading("c", true))).toBe(true);
  });
});

describe("pooledThread", () => {
  function streamed(active: boolean, deltas: number) {
    let latest = loaded("a");
    let parked: ThreadState | undefined = latest;
    let redraws = 0;
    for (let i = 0; i < deltas; i++) {
      latest = { ...latest, title: `chunk ${i}` };
      const next = pooledThread(latest, active, parked);
      if (next !== parked) redraws++;
      parked = next;
    }
    return { redraws, parked, latest };
  }

  test("a parked panel ignores a background stream and an active one follows it", () => {
    const hidden = streamed(false, 500);
    expect(hidden.redraws).toBe(0);
    expect(pooledThread(hidden.latest, true, hidden.parked)).toBe(hidden.latest);
    expect(streamed(true, 500).redraws).toBe(500);
  });

  test("a parked panel takes the latest once it can no longer stay mounted", () => {
    const parked = loaded("a");
    const reloading = loading("a");
    expect(pooledThread(reloading, false, parked)).toBe(reloading);
    expect(pooledThread(undefined, false, parked)).toBeUndefined();
    const back = loaded("a");
    expect(pooledThread(back, false, reloading)).toBe(back);
    expect(pooledThread(back, false, undefined)).toBe(back);
  });
});
