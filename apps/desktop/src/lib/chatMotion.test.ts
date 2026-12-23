import { afterEach, describe, expect, test } from "bun:test";
import {
  ARRIVAL_MS,
  animateActionFeedback,
  animateArrival,
  animateStateChange,
  createOnceLog,
  diffArrivals,
  FEEDBACK_MS,
  isFreshTimestamp,
  MOTION_EASE,
  shouldAnimateQueuedRow,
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

describe("diffArrivals", () => {
  test("seeds initial mount without arrivals and only returns live additions on commit", () => {
    const mount = diffArrivals(null, ["s1", "s2"]);
    expect(mount.arrived).toEqual([]);
    expect(Array.from(mount.nextSeen)).toEqual(["s1", "s2"]);

    const strictSecondCommit = diffArrivals(mount.nextSeen, ["s1", "s2"]);
    expect(strictSecondCommit.arrived).toEqual([]);

    const live = diffArrivals(mount.nextSeen, ["s1", "s2", "s3"]);
    expect(live.arrived).toEqual(["s3"]);
    expect(live.nextSeen.has("s3")).toBe(true);
    expect(mount.nextSeen.has("s3")).toBe(false);

    const remount = diffArrivals(null, ["s1", "s2", "s3"]);
    expect(remount.arrived).toEqual([]);
  });
});

describe("shouldAnimateQueuedRow", () => {
  test("animates fresh live queued rows once and skips restored, held, checking, or remounted rows", () => {
    const log = createOnceLog(10);
    const now = 50_000;
    expect(shouldAnimateQueuedRow({ id: "restored", queuedAt: now - 10_000 }, false, false, log, now)).toBe(
      false,
    );
    expect(shouldAnimateQueuedRow({ id: "missing-ts" }, false, false, log, now)).toBe(false);
    expect(shouldAnimateQueuedRow({ id: "held", queuedAt: now }, true, false, log, now)).toBe(false);
    expect(shouldAnimateQueuedRow({ id: "checking", queuedAt: now }, false, true, log, now)).toBe(false);
    expect(shouldAnimateQueuedRow({ id: "live-1", queuedAt: now - 100 }, false, false, log, now)).toBe(true);
    expect(shouldAnimateQueuedRow({ id: "live-1", queuedAt: now - 50 }, false, false, log, now)).toBe(false);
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
