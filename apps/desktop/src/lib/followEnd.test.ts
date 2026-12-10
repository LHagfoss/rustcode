import { describe, expect, test } from "bun:test";
import { followsEnd } from "./followEnd";

describe("following the end of the transcript", () => {
  test("content that shrinks while it is measured again keeps the follow", () => {
    expect(followsEnd(true, { top: 223, end: 223 }, { top: 63, end: 0 })).toBe(true);
  });

  test("content that grew before the scroll event arrived keeps the follow", () => {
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
