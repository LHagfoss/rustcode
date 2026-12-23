import { afterEach, describe, expect, test } from "bun:test";
import {
  ARRIVAL_MS,
  animateActionFeedback,
  animateArrival,
  animateStateChange,
  createOnceLog,
  FEEDBACK_MS,
  isFreshTimestamp,
  MOTION_EASE,
} from "./chatMotion";

const originalMatchMedia = globalThis.matchMedia;

afterEach(() => {
  globalThis.matchMedia = originalMatchMedia;
});

function setReducedMotion(reduced: boolean) {
  globalThis.matchMedia = ((query: string) => ({
    matches: reduced && query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof globalThis.matchMedia;
}

describe("createOnceLog", () => {
  test("claims each id at most once and respects seeded ids", () => {
    const log = createOnceLog(10);
    log.seed(["history-1", "history-2"]);
    expect(log.claim("history-1")).toBe(false);
    expect(log.claim("history-2")).toBe(false);
    expect(log.claim("live-1")).toBe(true);
    expect(log.claim("live-1")).toBe(false);
    expect(log.claim(undefined)).toBe(false);
  });

  test("evicts oldest entries past its bound", () => {
    const log = createOnceLog(2);
    expect(log.claim("a")).toBe(true);
    expect(log.claim("b")).toBe(true);
    expect(log.claim("c")).toBe(true);
    expect(log.has("a")).toBe(false);
    expect(log.has("b")).toBe(true);
    expect(log.has("c")).toBe(true);
  });
});

describe("isFreshTimestamp", () => {
  test("accepts recent live timestamps and rejects replayed history", () => {
    const now = 100_000;
    expect(isFreshTimestamp(undefined, now)).toBe(false);
    expect(isFreshTimestamp(now - 500, now)).toBe(true);
    expect(isFreshTimestamp(now - 2_000, now)).toBe(true);
    expect(isFreshTimestamp(now - 2_001, now)).toBe(false);
    expect(isFreshTimestamp(now - 60_000, now)).toBe(false);
  });
});

describe("chat motion animations", () => {
  test("animateActionFeedback and animateArrival respect reduced motion", () => {
    const calls: { keyframes: Keyframe[]; options: KeyframeAnimationOptions }[] = [];
    const el = {
      animate(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
        calls.push({ keyframes, options });
        return {} as Animation;
      },
    } as unknown as HTMLElement;

    setReducedMotion(false);
    animateActionFeedback(el);
    animateArrival(el, 6);
    animateStateChange(el);

    expect(calls[0]?.options).toEqual({ duration: FEEDBACK_MS, easing: MOTION_EASE });
    expect(calls[0]?.keyframes[0]?.transform).toBe("scale(0.92)");
    expect(calls[1]?.options).toEqual({ duration: ARRIVAL_MS, easing: MOTION_EASE });
    expect(calls[1]?.keyframes[0]?.transform).toBe("translateY(6px)");
    expect(calls[2]?.options).toEqual({ duration: FEEDBACK_MS, easing: MOTION_EASE });

    calls.length = 0;
    setReducedMotion(true);
    animateActionFeedback(el);
    animateArrival(el, 6);

    expect(calls[0]?.keyframes[0]?.transform).toBeUndefined();
    expect(calls[1]?.keyframes[0]?.transform).toBeUndefined();
  });
});
