import { describe, expect, mock, test } from "bun:test";
import {
  followsEnd,
  hasNewTurn,
  hasSubmission,
  latestBehavior,
  revealKeyboardFocus,
  stopLatest,
} from "./followEnd";

describe("following the end of the transcript", () => {
  test("follow queued sends and fresh answers but not queue edits or fading answers", () => {
    const message = { id: "q", text: "later" };
    const before = { queue: [message], answer: 1 };
    expect(hasSubmission({ queue: [] }, [message])).toBe(true);
    expect(hasSubmission(before, [{ ...message, text: "edited" }], 1)).toBe(false);
    expect(hasSubmission(before, [], 2)).toBe(true);
    expect(hasSubmission(before, [])).toBe(false);
  });

  test("opening or closing earlier updates does not count as a new message", () => {
    const closed = [{ id: "start" }, { id: "latest" }];
    const open = [closed[0]!, { id: "update" }, closed[1]!];
    expect(hasNewTurn(closed, open)).toBe(false);
    expect(hasNewTurn(open, closed)).toBe(false);
    expect(hasNewTurn(open, [...closed, { id: "new" }])).toBe(true);
    expect(hasNewTurn(open, open.slice(0, -1))).toBe(false);
    expect(
      hasNewTurn(
        open,
        open.map(({ id }) => ({ id: `reloaded-${id}` })),
      ),
    ).toBe(false);
    expect(hasNewTurn(open, [{ id: "u" }, { id: "v" }])).toBe(false);
  });

  test("Latest targets the nearby thread end directly even with reduced motion", () => {
    expect(latestBehavior(12000, 720)).toBeUndefined();
    expect(latestBehavior(365, 720)).toBe("smooth");
    expect(latestBehavior(365, 720, false)).toBe("instant");
  });

  test("Latest stays pinned on the way down until the reader scrolls back", () => {
    const moving = { top: 500, end: 12500 };
    expect(followsEnd(true, { top: 0, end: 12000 }, moving)).toBe(true);
    expect(followsEnd(true, moving, { top: 400, end: 12500 })).toBe(false);
  });

  test("content that shrinks while it is measured again keeps the follow", () => {
    expect(followsEnd(true, { top: 223, end: 223 }, { top: 63, end: 0 })).toBe(true);
  });

  test("content that grew before the scroll event arrived keeps the follow", () => {
    expect(followsEnd(true, { top: 465, end: 465 }, { top: 125, end: 585 }, true)).toBe(true);
    expect(followsEnd(true, { top: 62, end: 62 }, { top: 62, end: 244 })).toBe(true);
  });

  test("the reader scrolling away stops the follow, also while content grows", () => {
    expect(followsEnd(true, { top: 244, end: 244 }, { top: 100, end: 244 })).toBe(false);
    expect(followsEnd(true, { top: 244, end: 244 }, { top: 100, end: 300 })).toBe(false);
  });

  test("reading an earlier attempt below the end stops the follow", () => {
    expect(followsEnd(true, { top: 244, end: 244 }, { top: 400, end: 244 })).toBe(false);
  });

  test("layout does not resume a stopped follow, but coming back to the end does", () => {
    expect(followsEnd(false, { top: 223, end: 223 }, { top: 63, end: 0 })).toBe(false);
    expect(followsEnd(false, { top: 100, end: 244 }, { top: 210, end: 244 })).toBe(true);
  });
});

test("keyboard focus reveals the nearest edge without moving pointer focus", () => {
  const scrollIntoView = mock(() => {});
  const control = { scrollIntoView };
  let keyboard = false;
  const container = {
    querySelector: (selector: string) =>
      keyboard && selector === "[data-keyboard-nav] :focus" ? control : null,
  };
  revealKeyboardFocus(container);
  expect(scrollIntoView).not.toHaveBeenCalled();
  keyboard = true;
  revealKeyboardFocus(container);
  expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
});

test("interrupting Latest stops native motion at the current offset", () => {
  const scrollTo = mock(() => {});
  stopLatest({ scrollTop: 4821, scrollTo });
  expect(scrollTo).toHaveBeenCalledWith({ top: 4821, behavior: "instant" });
});
