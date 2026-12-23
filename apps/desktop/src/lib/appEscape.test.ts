import { describe, expect, test } from "bun:test";
import { blocksSettingsEscape } from "./appEscape";

function makeTarget({
  inputType,
  editableAncestor = false,
  isContentEditable = false,
}: {
  inputType?: string;
  editableAncestor?: boolean;
  isContentEditable?: boolean;
} = {}): EventTarget {
  const target = {
    isContentEditable,
    closest(selector: string) {
      if (selector === "input") {
        return inputType !== undefined ? { type: inputType } : null;
      }
      return editableAncestor ? target : null;
    },
  };
  return target as unknown as EventTarget;
}

describe("blocksSettingsEscape", () => {
  const cases: { label: string; target: EventTarget | null; expected: boolean }[] = [
    { label: "range slider", target: makeTarget({ inputType: "range" }), expected: false },
    { label: "uppercase RANGE slider", target: makeTarget({ inputType: "RANGE" }), expected: false },
    { label: "radio input", target: makeTarget({ inputType: "radio" }), expected: false },
    { label: "checkbox input", target: makeTarget({ inputType: "checkbox" }), expected: false },
    { label: "button input", target: makeTarget({ inputType: "button" }), expected: false },
    { label: "submit input", target: makeTarget({ inputType: "submit" }), expected: false },
    { label: "reset input", target: makeTarget({ inputType: "reset" }), expected: false },
    { label: "image input", target: makeTarget({ inputType: "image" }), expected: false },
    { label: "nav button or container", target: makeTarget(), expected: false },
    { label: "null target", target: null, expected: false },
    { label: "non-element target", target: {} as EventTarget, expected: false },
    { label: "text input", target: makeTarget({ inputType: "text" }), expected: true },
    { label: "empty/default input type", target: makeTarget({ inputType: "" }), expected: true },
    { label: "search input", target: makeTarget({ inputType: "search" }), expected: true },
    { label: "email input", target: makeTarget({ inputType: "email" }), expected: true },
    { label: "number input", target: makeTarget({ inputType: "number" }), expected: true },
    { label: "password input", target: makeTarget({ inputType: "password" }), expected: true },
    { label: "url input", target: makeTarget({ inputType: "url" }), expected: true },
    { label: "tel input", target: makeTarget({ inputType: "tel" }), expected: true },
    { label: "color input", target: makeTarget({ inputType: "color" }), expected: true },
    { label: "date input", target: makeTarget({ inputType: "date" }), expected: true },
    { label: "file input", target: makeTarget({ inputType: "file" }), expected: true },
    {
      label: "textarea/select/textbox ancestor",
      target: makeTarget({ editableAncestor: true }),
      expected: true,
    },
    { label: "contenteditable element", target: makeTarget({ isContentEditable: true }), expected: true },
  ];

  test.each(cases)("$label -> $expected", ({ target, expected }) => {
    expect(blocksSettingsEscape(target)).toBe(expected);
  });
});
