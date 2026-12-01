import { describe, expect, test } from "bun:test";
import { effortStepAt, effortStepKey } from "./ModelEffort";

describe("the effort slider", () => {
  test("a press lands on the nearest level, the ends half a knob in", () => {
    expect(effortStepAt(0, 224, 5)).toBe(0);
    expect(effortStepAt(12, 224, 5)).toBe(0);
    expect(effortStepAt(112, 224, 5)).toBe(2);
    expect(effortStepAt(224, 224, 5)).toBe(4);
    expect(effortStepAt(80, 224, 1)).toBe(0);
  });
  test("the keys step it and stop at the ends", () => {
    expect(effortStepKey("ArrowRight", 1, 4)).toBe(2);
    expect(effortStepKey("ArrowLeft", 0, 4)).toBe(0);
    expect(effortStepKey("ArrowUp", 3, 4)).toBe(3);
    expect(effortStepKey("Home", 3, 4)).toBe(0);
    expect(effortStepKey("End", 0, 4)).toBe(3);
    expect(effortStepKey("a", 1, 4)).toBeNull();
  });
});
