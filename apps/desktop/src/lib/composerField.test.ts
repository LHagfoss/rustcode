import { expect, test } from "bun:test";
import { offsetAfter } from "./composerField";

test("an offset follows the edits before it, and leaves text taken from under it", () => {
  const edits = [
    { from: 0, to: 2, insert: "" },
    { from: 6, to: 6, insert: "ab" },
  ];
  expect(offsetAfter(1, edits)).toBe(0);
  expect(offsetAfter(4, edits)).toBe(2);
  expect(offsetAfter(9, edits)).toBe(9);
});
