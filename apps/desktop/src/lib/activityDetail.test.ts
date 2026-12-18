import { expect, test } from "bun:test";
import { initialActivityDetail, parseActivityDetail } from "./activityDetail";

test("a stored choice wins, and an unknown value is no choice", () => {
  expect(initialActivityDetail("hidden", null, true)).toBe("hidden");
  expect(initialActivityDetail("detailed", "0", true)).toBe("detailed");
  expect(parseActivityDetail("verbose")).toBeUndefined();
});

test("a new install starts Detailed; a returning one keeps the chat it had", () => {
  expect(initialActivityDetail(null, null, false)).toBe("detailed");
  expect(initialActivityDetail(null, null, true)).toBe("compact");
  expect(initialActivityDetail(null, "1", false)).toBe("compact");
  expect(initialActivityDetail(null, "0", true)).toBe("hidden");
  expect(initialActivityDetail("bogus", null, true)).toBe("compact");
});
