import { describe, expect, test } from "bun:test";
import { COMPOSER_CONTROLS, pressFocusesField } from "./composerFocus";

function element(matches: string[], inCard = true) {
  const target = {
    closest: (selector: string) => (matches.some((m) => selector.split(", ").includes(m)) ? target : null),
  };
  const card = { contains: (node: unknown) => inCard && node === target };
  return { target, card };
}

describe("a press on the composer card", () => {
  test("focuses the field from the card's background, padding and notices", () => {
    const { target, card } = element([]);
    expect(pressFocusesField(target, card)).toBe(true);
  });

  test("leaves buttons, links, the field itself and menus their own click", () => {
    for (const control of [
      "[data-permission-review]",
      "button",
      "a[href]",
      "textarea",
      "[role=menuitem]",
      "[role=button]",
    ]) {
      expect(COMPOSER_CONTROLS.split(", ")).toContain(control);
      const { target, card } = element([control]);
      expect(pressFocusesField(target, card)).toBe(false);
    }
  });

  test("ignores a press in a popover portaled out of the card", () => {
    const { target, card } = element([], false);
    expect(pressFocusesField(target, card)).toBe(false);
  });
});
