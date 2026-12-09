import { expect, test } from "bun:test";
import { shownScreen, subScreenRows } from "./subScreens";

const none = { delegates: 0, changes: false, files: 0, pullsOn: false, pulls: 0, turns: 0 };

test("a thread with delegates gets one Delegates row that opens its own screen", () => {
  const rows = subScreenRows({ ...none, delegates: 3, changes: true, files: 6, pullsOn: true, turns: 62 });
  expect(rows.map((row) => [row.id, row.count])).toEqual([
    ["delegates", 3],
    ["changes", 6],
    ["pulls", undefined],
    ["log", 62],
  ]);
  expect(rows.filter((row) => row.id === "delegates")).toHaveLength(1);
});

test("lists a thread cannot have get no row, and Turns is always there", () => {
  expect(subScreenRows(none).map((row) => row.id)).toEqual(["log"]);
});

test("an open screen whose row went away returns to the overview", () => {
  const rows = subScreenRows({ ...none, turns: 2 });
  expect(shownScreen(rows, "delegates")).toBeNull();
  expect(shownScreen(rows, "log")).toBe("log");
  expect(shownScreen(rows, null)).toBeNull();
});
