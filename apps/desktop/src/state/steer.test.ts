// The pure half of visible steering: which plan step was active when a note was read, and how long a step has run (`state/steer.ts`).

import { describe, expect, test } from "bun:test";
import type { PlanEntry } from "../acp/types";
import { queueView } from "./queue";
import { activeStep, advancePlanClocks, planClock, stepElapsed } from "./steer";
import {
  appendSteer,
  applyUpdate,
  beginTurn,
  confirmSteer,
  emptyThread,
  requeueSteers,
  withContinueMark,
  withdrawSteer,
  withWakeMark,
} from "./thread";

const step = (content: string, status: PlanEntry["status"] = "pending"): PlanEntry => ({ content, status });

describe("the step a turn is on", () => {
  test("is the one in progress, and nothing when the plan has no step on", () => {
    expect(activeStep([step("a", "completed"), step("b", "in_progress"), step("c", "in_progress")])).toEqual({
      index: 1,
      content: "b",
    });
    expect(activeStep([step("a", "completed"), step("b")])).toBeUndefined();
    expect(activeStep([])).toBeUndefined();
  });
});

describe("plan step clocks", () => {
  test("a clock starts when the turn comes to a step and stops when it finishes it", () => {
    let clocks = advancePlanClocks({}, [step("a", "completed"), step("b", "in_progress")], 1000, true);
    expect(clocks).toEqual({ b: { startedAt: 1000 } });
    // The same step in a later update keeps its start: the clock runs from when it came up.
    clocks = advancePlanClocks(clocks, [step("a", "completed"), step("b", "in_progress")], 4000, true);
    expect(clocks).toEqual({ b: { startedAt: 1000 } });
    expect(stepElapsed(step("b", "in_progress"), planClock(clocks, "b"), 7000, true)).toBe(6000);
    clocks = advancePlanClocks(clocks, [step("a", "completed"), step("b", "completed")], 8000, true);
    expect(clocks).toEqual({ b: { startedAt: 1000, endedAt: 8000 } });
  });

  test("a finished step keeps its whole time, and a running one is only clocked while the turn runs", () => {
    const clock = { startedAt: 1000, endedAt: 8000 };
    expect(stepElapsed(step("b", "completed"), clock, 99_000, false)).toBe(7000);
    expect(stepElapsed(step("b", "completed"), clock, 99_000, true)).toBe(7000);
    // A step still on in a thread that is not running says nothing: its end was never seen.
    expect(stepElapsed(step("b", "in_progress"), { startedAt: 1000 }, 99_000, false)).toBeUndefined();
    // And a step the app never saw start has no duration at all.
    expect(stepElapsed(step("b", "completed"), undefined, 99_000, true)).toBeUndefined();
  });

  test("a step the app only sees finished is not given a made-up duration", () => {
    const clocks = advancePlanClocks({}, [step("a", "completed")], 5000, true);
    expect(clocks).toEqual({});
    expect(stepElapsed(step("a", "completed"), planClock(clocks, "a"), 6000, true)).toBeUndefined();
  });

  test("nothing is clocked for a thread that is not running: a replay is not a timeline", () => {
    expect(advancePlanClocks({}, [step("a", "in_progress")], 1000, false)).toEqual({});
    const before = { a: { startedAt: 10 } };
    expect(advancePlanClocks(before, [step("a", "completed")], 9000, false)).toBe(before);
  });

  test("a step that comes up again starts a new clock, and a dropped step takes its clock with it", () => {
    let clocks = advancePlanClocks({}, [step("a", "in_progress")], 1000, true);
    clocks = advancePlanClocks(clocks, [step("a", "completed")], 3000, true);
    clocks = advancePlanClocks(clocks, [step("a", "in_progress")], 5000, true);
    expect(clocks).toEqual({ a: { startedAt: 5000 } });
    expect(advancePlanClocks(clocks, [step("b", "in_progress")], 6000, true)).toEqual({
      b: { startedAt: 6000 },
    });
  });

  test("a step put back to pending keeps the clock it had", () => {
    expect(advancePlanClocks({ a: { startedAt: 10 } }, [step("a")], 4000, true)).toEqual({
      a: { startedAt: 10 },
    });
  });
});

describe("steered app notices", () => {
  const running = beginTurn(emptyThread("s", "/p"), "go", 1);
  const summary = "1 delegate asks";
  const wake = withWakeMark(`${summary}\n\nDelegate asks:\n- link_id a/b`);

  test("delivery and replay keep notices out of manual steering notes", () => {
    for (const [text, origin] of [
      [wake, "wake"],
      [withContinueMark("Continued"), "continued"],
    ] as const) {
      const pending = appendSteer(running, text, 2, undefined, "s1", true);
      const notice = { text, steered: true, [origin]: true };
      expect(pending.items.at(-1)).toMatchObject(notice);
      expect(withdrawSteer(pending, "s1").items).toEqual(running.items);
      const confirmed = confirmSteer(pending, "s1");
      const replay = applyUpdate(running, { kind: "user", text, steered: true });
      for (const state of [confirmed, replay]) {
        expect(state.items.at(-1)).toMatchObject({ ...notice, steering: undefined });
        expect(state.steers).toEqual([]);
        expect(state.turn).toBe(running.turn);
      }
    }
  });

  test("an unread wake stays out of editable messages and leaves a manual steer intact", () => {
    const manual = appendSteer(running, summary);
    const state = requeueSteers(appendSteer(manual, wake), [wake]);
    expect(state.items).toEqual(manual.items);
    expect(state.steers).toHaveLength(1);
    expect(queueView(state)).toMatchObject({ messages: [], wake: summary });
  });
});
