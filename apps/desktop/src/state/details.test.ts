import { expect, test } from "bun:test";
import { contextPercent } from "./details";

test("contextPercent is capped and needs a window size", () => {
  expect(contextPercent(undefined)).toBeUndefined();
  expect(contextPercent({ used: 5, size: 0, estimated: false })).toBeUndefined();
  expect(contextPercent({ used: 50, size: 200, estimated: false })).toBe(25);
  expect(contextPercent({ used: 300, size: 200, estimated: false })).toBe(100);
});
