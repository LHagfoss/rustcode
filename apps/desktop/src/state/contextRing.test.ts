import { describe, expect, test } from "bun:test";
import { contextRingState, contextTone, shortTokens } from "./contextRing";

describe("shortTokens", () => {
  test("shortens thousands and millions", () => {
    expect(shortTokens(950)).toBe("950");
    expect(shortTokens(1_234)).toBe("1.2K");
    expect(shortTokens(12_400)).toBe("12K");
    expect(shortTokens(200_000)).toBe("200K");
    expect(shortTokens(1_000_000)).toBe("1M");
    expect(shortTokens(1_500_000)).toBe("1.5M");
  });
});

describe("contextTone", () => {
  test("turns warning at 75% and danger at 90%", () => {
    expect(contextTone(74)).toBe("muted");
    expect(contextTone(75)).toBe("warning");
    expect(contextTone(89)).toBe("warning");
    expect(contextTone(90)).toBe("danger");
    expect(contextTone(100)).toBe("danger");
  });
});

describe("contextRingState", () => {
  test("shows nothing when the harness reports no window size", () => {
    expect(contextRingState(undefined)).toBeUndefined();
    expect(contextRingState({ used: 10, size: 0, estimated: false })).toBeUndefined();
  });

  test("labels exact usage and its share", () => {
    const ring = contextRingState({ used: 142_000, size: 200_000, estimated: false });
    expect(ring).toMatchObject({ percent: 71, tone: "muted", urgent: false });
    expect(ring?.label).toBe("142K of 200K tokens used (71%)");
  });

  test("marks an estimate and a nearly full window", () => {
    const ring = contextRingState({ used: 185_000, size: 200_000, estimated: true });
    expect(ring).toMatchObject({ percent: 93, tone: "danger", urgent: true });
    expect(ring?.label).toBe("About 185K of 200K tokens used (93%)");
  });

  test("caps an overfull window and keeps a sliver visible", () => {
    expect(contextRingState({ used: 300, size: 200, estimated: false })?.fraction).toBe(1);
    expect(contextRingState({ used: 1, size: 200_000, estimated: false })?.label).toContain("(<1%)");
  });
});
