import { describe, expect, test } from "bun:test";
import { sweepDirection, sweepFrames } from "./hoverSweep";

const row = { width: 300, height: 28 };
const button = { width: 28, height: 28 };

describe("the direction a hover fill sweeps", () => {
  test("follows the pointer", () => {
    expect(sweepDirection({ x: 5, y: 1 }, button)).toBe("right");
    expect(sweepDirection({ x: -5, y: 1 }, button)).toBe("left");
    expect(sweepDirection({ x: 1, y: 5 }, button)).toBe("down");
    expect(sweepDirection({ x: 1, y: -5 }, button)).toBe("up");
  });

  test("goes from row to row on a diagonal move over wide rows", () => {
    expect(sweepDirection({ x: 12, y: 4 }, row)).toBe("down");
    expect(sweepDirection({ x: 12, y: -4 }, row)).toBe("up");
  });

  test("is none for a still pointer or an element without a box", () => {
    expect(sweepDirection({ x: 0, y: 0 }, row)).toBeUndefined();
    expect(sweepDirection({ x: 3, y: 3 }, { width: 0, height: 0 })).toBeUndefined();
  });
});

test("opposite sweeps run the same track the other way", () => {
  for (const [one, other] of [
    ["left", "right"],
    ["up", "down"],
  ] as const) {
    const [start, end] = sweepFrames("red", "blue", one);
    const [otherStart, otherEnd] = sweepFrames("red", "blue", other);
    expect(start?.backgroundPosition).toBe(otherEnd?.backgroundPosition);
    expect(end?.backgroundPosition).toBe(otherStart?.backgroundPosition);
    expect(start?.backgroundSize).toBe(otherStart?.backgroundSize);
  }
});
