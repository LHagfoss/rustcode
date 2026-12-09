import { beforeEach, describe, expect, test } from "bun:test";
import { emptyThread, type ThreadState } from "./thread";
import {
  KEPT_IDLE_THREADS,
  recentThreads,
  releaseIdleThreads,
  resetThreadRetentionForTests,
  threadsToRelease,
  touchThread,
} from "./threadRetention";

const loaded = (id: string, patch: Partial<ThreadState> = {}): ThreadState => ({
  ...emptyThread(id, "/repo"),
  load: { phase: "loaded" },
  ...patch,
});

const book = (...threads: ThreadState[]) => Object.fromEntries(threads.map((t) => [t.id, t]));

describe("thread retention", () => {
  beforeEach(resetThreadRetentionForTests);

  test("keeps only the most recently opened idle threads", () => {
    const threads = book(loaded("a"), loaded("b"), loaded("c"), loaded("d"));
    expect(threadsToRelease(threads, new Set(), ["d", "c", "b", "a"], 2).sort()).toEqual(["a", "b"]);
  });

  test("never releases the shown thread, however old", () => {
    const threads = book(loaded("a"), loaded("b"), loaded("c"));
    expect(threadsToRelease(threads, new Set(["a"]), ["c", "b", "a"], 0).sort()).toEqual(["b", "c"]);
  });

  test("never releases a thread with something live in it", () => {
    const threads = book(
      loaded("running", { turn: { kind: "user", startedAt: 1 } }),
      loaded("engine", { enginePhase: { startedAt: 1 } }),
      loaded("asking", { permissions: [{} as ThreadState["permissions"][number]] }),
      loaded("queued", { queue: [{} as ThreadState["queue"][number]] }),
      { ...emptyThread("opening", "/repo"), load: { phase: "loading" } },
      loaded("idle"),
    );
    expect(threadsToRelease(threads, new Set(), [], 0)).toEqual(["idle"]);
  });

  test("threads never touched go before recently opened ones", () => {
    const threads = book(loaded("old"), loaded("fresh"));
    expect(threadsToRelease(threads, new Set(), ["fresh"], 1)).toEqual(["old"]);
  });

  test("opening many threads one after another keeps memory bounded", () => {
    let threads: Record<string, ThreadState> = {};
    for (let i = 0; i < 50; i++) {
      const id = `t${i}`;
      touchThread(id);
      threads = releaseIdleThreads({ ...threads, [id]: loaded(id) }, new Set([id]));
    }
    expect(Object.keys(threads)).toHaveLength(KEPT_IDLE_THREADS + 1);
    expect(threads.t49).toBeDefined();
    expect(threads.t0).toBeUndefined();
  });

  test("touching moves a thread to the front once", () => {
    touchThread("a");
    touchThread("b");
    touchThread("a");
    expect(recentThreads()).toEqual(["a", "b"]);
  });

  test("answers the same object when nothing goes", () => {
    const threads = book(loaded("a"));
    expect(releaseIdleThreads(threads, new Set())).toBe(threads);
  });
});
