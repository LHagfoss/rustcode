import { describe, expect, test } from "bun:test";
import { changedShots, summaryFor, countDiffering, MIN_PIXELS } from "./uiShots";

const png = (text: string) => Buffer.from(text);

describe("countDiffering", () => {
  test("ignores small channel moves and counts each moved pixel once", () => {
    const a = [10, 10, 10, 255, 10, 10, 10, 255, 10, 10, 10, 255];
    const b = [20, 10, 10, 255, 90, 90, 10, 255, 10, 10, 10, 0];
    expect(countDiffering(a, b, 16)).toBe(1);
  });
});

describe("changedShots", () => {
  test("lists views that moved past the threshold, appeared or disappeared", async () => {
    const before = new Map([
      ["home-dark.png", png("a")],
      ["thread-dark.png", png("b")],
      ["noise-dark.png", png("n")],
      ["gone-dark.png", png("c")],
    ]);
    const after = new Map([
      ["home-dark.png", png("a")],
      ["thread-dark.png", png("B")],
      ["noise-dark.png", png("N")],
      ["new-dark.png", png("d")],
    ]);
    const moved = async (a: Buffer) => (a.toString() === "n" ? MIN_PIXELS : MIN_PIXELS + 1);
    expect(await changedShots(before, after, moved)).toEqual([
      "gone-dark.png",
      "new-dark.png",
      "thread-dark.png",
    ]);
  });
});

describe("summaryFor", () => {
  test("distinguishes no captures from no changes", () => {
    expect(summaryFor([], 0)).toContain("No UI screenshots were captured");
    expect(summaryFor([], 8)).toBe("None of the 8 captured UI views changed.\n");
  });

  test("lists the changed views for the artifact download", () => {
    const body = summaryFor(["thread-light.png"], 8);
    expect(body).toContain("1 of 8 captured views changed");
    expect(body).toContain("- thread-light");
  });
});
