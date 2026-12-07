import { describe, expect, test } from "bun:test";
import { isImeEvent } from "./ime";

describe("isImeEvent", () => {
  test("a composing keydown is the input method's", () => {
    expect(isImeEvent({ isComposing: true, keyCode: 13 })).toBe(true);
  });

  test("the legacy 229 code counts even without isComposing", () => {
    expect(isImeEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeEvent({ keyCode: 229 })).toBe(true);
  });

  test("an ordinary keydown is not", () => {
    expect(isImeEvent({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeEvent({})).toBe(false);
  });
});
