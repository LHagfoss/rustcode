import { describe, expect, test } from "bun:test";
import {
  dragOpacity,
  dragState,
  holdSelection,
  isClick,
  type SelectionDoc,
  startsDrag,
  stretch,
  TOAST_DISMISS_PX,
  TOAST_FLICK_PX,
  TOAST_PULL_MAX,
  TOAST_RIGHT_GIVE,
  TOAST_TEAR_PX,
  unstretch,
} from "./toastDrag";

describe("toast drag", () => {
  test("left swipes dismiss past 48px", () => {
    expect(dragState(-TOAST_DISMISS_PX).dismiss).toBe(false);
    expect(dragState(-(TOAST_DISMISS_PX + 1)).dismiss).toBe(true);
    expect(dragState(-40)).toMatchObject({ away: 40, tornOff: false });
  });

  test("the pull is elastic and never carries the card past its limit", () => {
    expect(stretch(0)).toBe(0);
    const near = -stretch(-20);
    const far = -stretch(-200);
    expect(near).toBeGreaterThan(15);
    expect(near).toBeLessThan(20);
    expect(far - -stretch(-180)).toBeLessThan(near / 2);
    expect(-stretch(-100_000)).toBeLessThanOrEqual(TOAST_PULL_MAX);
  });

  test("a long pull tears the toast off before the release", () => {
    expect(dragState(-(TOAST_TEAR_PX - 1))).toMatchObject({ tornOff: false, dismiss: true });
    expect(dragState(-TOAST_TEAR_PX)).toMatchObject({ tornOff: true, dismiss: true });
    expect(dragState(-100_000).tornOff).toBe(true);
  });

  test("a press mid spring-back resumes the pull the card shows", () => {
    for (const pull of [-90, -30, 0, 5, 40]) expect(unstretch(stretch(pull))).toBeCloseTo(pull, 6);
    expect(Number.isFinite(unstretch(-TOAST_PULL_MAX))).toBe(true);
    expect(Number.isFinite(unstretch(TOAST_RIGHT_GIVE))).toBe(true);
  });

  test("a fast left flick dismisses", () => {
    expect(dragState(-30, 40).dismiss).toBe(true);
    expect(dragState(-30, 400).dismiss).toBe(false);
    expect(dragState(-(TOAST_FLICK_PX - 1), 5).dismiss).toBe(false);
  });

  test("right swipes and flicks only give a little and never dismiss", () => {
    expect(dragState(100)).toMatchObject({ away: 0, dismiss: false, tornOff: false });
    expect(dragState(100).dx).toBeLessThanOrEqual(TOAST_RIGHT_GIVE);
    expect(dragState(100_000).dx).toBeLessThanOrEqual(TOAST_RIGHT_GIVE);
    expect(dragState(30, 40).dismiss).toBe(false);
  });

  test("no horizontal travel leaves the toast in place", () => {
    expect(dragState(0, 5)).toEqual({ dx: 0, away: 0, dismiss: false, tornOff: false });
    expect(isClick(0, 60)).toBe(false);
  });

  test("the card fades as it is pulled, to a fifth where it tears off", () => {
    expect(dragOpacity(0)).toBe(1);
    expect(dragOpacity(TOAST_TEAR_PX / 2)).toBeCloseTo(0.6, 6);
    expect(dragOpacity(TOAST_TEAR_PX)).toBeCloseTo(0.2, 6);
    expect(dragOpacity(1000)).toBe(0.2);
  });

  test("a press that barely moves is a click", () => {
    expect(isClick(0, 0)).toBe(true);
    expect(isClick(2, 2)).toBe(true);
    expect(isClick(6, 0)).toBe(true);
    expect(isClick(10, 0)).toBe(false);
  });

  test("a press on a control is a click, never a drag", () => {
    expect(startsDrag(null)).toBe(true);
    expect(startsDrag({ closest: () => null })).toBe(true);
    expect(startsDrag({ closest: () => ({}) })).toBe(false);
  });

  test("holding selection turns it off on html and body and gives both back once", () => {
    const listeners = new Set<(event: { preventDefault(): void }) => void>();
    const doc: SelectionDoc = {
      documentElement: { style: { userSelect: "auto" } },
      body: { style: { userSelect: "text" } },
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    };
    const release = holdSelection(doc);
    expect(doc.documentElement.style.userSelect).toBe("none");
    expect(doc.body.style.userSelect).toBe("none");
    expect(listeners.size).toBe(1);
    // A native selection that starts anyway is cancelled.
    let prevented = false;
    for (const listener of listeners) listener({ preventDefault: () => (prevented = true) });
    expect(prevented).toBe(true);
    // Every way a drag ends calls this; only the first one restores.
    release();
    expect(doc.documentElement.style.userSelect).toBe("auto");
    expect(doc.body.style.userSelect).toBe("text");
    expect(listeners.size).toBe(0);
    release();
    expect(doc.documentElement.style.userSelect).toBe("auto");
  });

  test("releasing after the document was already put back leaves it alone", () => {
    const doc: SelectionDoc = {
      documentElement: { style: { userSelect: "auto" } },
      body: { style: { userSelect: "auto" } },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const release = holdSelection(doc);
    release();
    release();
    expect(doc.documentElement.style.userSelect).toBe("auto");
    expect(doc.body.style.userSelect).toBe("auto");
  });
});
