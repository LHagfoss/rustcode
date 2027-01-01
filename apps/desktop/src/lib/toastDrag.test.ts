import { describe, expect, test } from "bun:test";
import {
  dragOpacity,
  edgeTranslate,
  follow,
  holdSelection,
  isClick,
  leaves,
  releaseSpeed,
  type SelectionDoc,
  startsDrag,
  TOAST_GIVE,
  TOAST_LEAVE_MAX,
  throwMs,
  toastEdge,
  towardsEdge,
  unfollow,
} from "./toastDrag";

describe("toast drag", () => {
  test("every position leaves by its own nearest edge", () => {
    expect(["bottom-right", "top-right", "bottom-left", "top-center"].map(toastEdge)).toEqual([
      "right",
      "right",
      "left",
      "top",
    ]);
    expect(towardsEdge("right", 30, 5)).toBe(30);
    expect(towardsEdge("left", 30, 5)).toBe(-30);
    expect(towardsEdge("top", 30, -5)).toBe(5);
    expect(edgeTranslate("right", 20)).toBe("20px 0px");
    expect(edgeTranslate("left", 20)).toBe("-20px 0px");
    expect(edgeTranslate("top", 20)).toBe("0px -20px");
  });

  test("the card stays under the pointer towards the edge and gives a little the other way", () => {
    for (const pull of [0, 1, 40, 300]) expect(follow(pull)).toBe(pull);
    expect(follow(-4)).toBeLessThan(-3);
    expect(follow(-100_000)).toBeGreaterThanOrEqual(-TOAST_GIVE);
  });

  test("a press mid spring-back picks the card up where it is", () => {
    for (const pull of [90, 30, 0, -5, -20]) expect(unfollow(follow(pull))).toBeCloseTo(pull, 6);
    expect(Number.isFinite(unfollow(-TOAST_GIVE))).toBe(true);
  });

  test("a slow pull leaves past a third of the card, never more than 96px", () => {
    expect(leaves(60, 0, 200)).toBe(false);
    expect(leaves(80, 0, 200)).toBe(true);
    expect(leaves(TOAST_LEAVE_MAX + 1, 0, 2000)).toBe(true);
    expect(leaves(20, 0, 42)).toBe(false);
    expect(leaves(30, 0, 42)).toBe(true);
  });

  test("a short flick towards the edge leaves, and away from it never does", () => {
    expect(leaves(24, 0.8, 240)).toBe(true);
    expect(leaves(24, 0.1, 240)).toBe(false);
    expect(leaves(-40, 2, 240)).toBe(false);
  });

  test("bringing the card back before letting go keeps it", () => {
    expect(leaves(200, -0.4, 240)).toBe(false);
  });

  test("the release speed comes from the end of the drag, and a pause resets it", () => {
    const samples = [
      { at: 0, pull: 0 },
      { at: 400, pull: 10 },
      { at: 440, pull: 50 },
    ];
    expect(releaseSpeed(samples, 440)).toBe(1);
    expect(releaseSpeed(samples, 900)).toBe(0);
    expect(releaseSpeed([], 0)).toBe(0);
  });

  test("a thrown card keeps its speed within a short exit", () => {
    expect(throwMs(300, 2)).toBe(150);
    expect(throwMs(300, 0)).toBe(220);
    expect(throwMs(20, 5)).toBe(120);
  });

  test("the card thins out as it goes but stays visible under the pointer", () => {
    expect(dragOpacity(-10, 200)).toBe(1);
    expect(dragOpacity(100, 200)).toBeCloseTo(0.7, 6);
    expect(dragOpacity(1000, 200)).toBeCloseTo(0.4, 6);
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
