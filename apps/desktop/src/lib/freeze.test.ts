import { expect, test } from "bun:test";
import { FreezeHistory } from "./freeze";
import { timeRequest, track } from "./freezeActions";

const beat = (at: number, wall = at) => ({ at, wall, running: true, streaming: true });

test("normal streaming and the 250 ms boundary are quiet, a longer gap reports once", () => {
  const history = new FreezeHistory();
  for (const at of [0, 100, 200, 450]) expect(history.beat(beat(at))).toBeUndefined();
  history.mark("queue", 500);
  history.frame = { startTime: 490, duration: 200, renderStart: 510, styleAndLayoutStart: 530 };
  expect(history.beat({ ...beat(701), streaming: false })).toMatchObject({
    gapMs: 251,
    recovered: 701,
    streamingBefore: true,
    streamingAfter: false,
    actions: [{ action: "queue", ageMs: 201 }],
    renderMs: 180,
    layoutMs: 160,
  });
  expect(history.beat(beat(801))).toBeUndefined();
});

test("sleep resets context and a fresh foreground history has no previous beat", () => {
  const history = new FreezeHistory();
  history.beat(beat(0));
  history.mark("send", 1);
  expect(history.beat(beat(350, 60000))).toBeUndefined();
  expect(history.beat(beat(750, 60400))?.actions).toEqual([]);
  expect(new FreezeHistory().beat(beat(90000))).toBeUndefined();
});

test("only bounded, recent action categories and allowlisted requests survive", () => {
  const history = new FreezeHistory();
  history.beat(beat(6000));
  history.mark("send", 0);
  expect(history.beat(beat(6400))?.actions).toEqual([]);
  for (let i = 0; i < 20; i++) history.mark("navigate", 6400 + i);
  track(history);
  try {
    expect(timeRequest("private/user/content")).toBeUndefined();
    timeRequest("_rustcode/steer")?.();
    expect(history.marks).toHaveLength(12);
    expect(history.marks.at(-1)?.action).toBe("steerRequest");
    expect(history.marks.at(-1)?.roundTripMs).toBeDefined();
  } finally {
    track();
  }
});
