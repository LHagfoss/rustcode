import { expect, test } from "bun:test";
import { EMPTY_HISTORY, MAX_THREAD_HISTORY, pushThreadHistory, stepThreadHistory } from "./threadHistory";

const allValid = () => true;

test("pushes visits without adjacent duplicates", () => {
  let h = pushThreadHistory(EMPTY_HISTORY, "a");
  h = pushThreadHistory(h, "a");
  h = pushThreadHistory(h, "b");
  h = pushThreadHistory(h, "c");
  expect(h).toEqual({ entries: ["a", "b", "c"], index: 2 });
});

test("steps back and forward through visited threads", () => {
  const h = pushThreadHistory(pushThreadHistory(pushThreadHistory(EMPTY_HISTORY, "a"), "b"), "c");
  const back1 = stepThreadHistory(h, -1, allValid);
  expect(back1.target).toBe("b");
  const back2 = stepThreadHistory(back1.next, -1, allValid);
  expect(back2.target).toBe("a");
  const back3 = stepThreadHistory(back2.next, -1, allValid);
  expect(back3.target).toBeNull();
  const fwd = stepThreadHistory(back2.next, 1, allValid);
  expect(fwd.target).toBe("b");
});

test("pushing after stepping back drops the forward branch", () => {
  let h = pushThreadHistory(pushThreadHistory(pushThreadHistory(EMPTY_HISTORY, "a"), "b"), "c");
  h = stepThreadHistory(h, -1, allValid).next;
  h = pushThreadHistory(h, "d");
  expect(h).toEqual({ entries: ["a", "b", "d"], index: 2 });
});

test("skips threads that no longer exist", () => {
  const h = pushThreadHistory(pushThreadHistory(pushThreadHistory(EMPTY_HISTORY, "a"), "gone"), "c");
  const res = stepThreadHistory(h, -1, (id) => id !== "gone");
  expect(res.target).toBe("a");
  expect(res.next.index).toBe(0);
});

test("caps history length at MAX_THREAD_HISTORY", () => {
  let h = EMPTY_HISTORY;
  for (let i = 0; i < MAX_THREAD_HISTORY + 10; i++) {
    h = pushThreadHistory(h, `t-${i}`);
  }
  expect(h.entries.length).toBe(MAX_THREAD_HISTORY);
  expect(h.entries[0]).toBe("t-10");
  expect(h.index).toBe(MAX_THREAD_HISTORY - 1);
});
