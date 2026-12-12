import { describe, expect, test } from "bun:test";
import { foldedAgainst, glideMotion, nearestEdge, sameBox } from "./glide";

describe("the moving highlight", () => {
  const still = { shown: true, sameRow: true, moved: false, underway: false };

  test("starts on the row it first shows on", () => {
    expect(glideMotion({ ...still, shown: false, sameRow: false, moved: true })).toBe("jump");
  });

  test("slides from one row to another", () => {
    expect(glideMotion({ ...still, sameRow: false, moved: true })).toBe("glide");
  });

  test("goes along at once with a row that moves under it", () => {
    expect(glideMotion({ ...still, moved: true })).toBe("jump");
  });

  test("keeps sliding when its row moves while it is on its way", () => {
    expect(glideMotion({ ...still, moved: true, underway: true })).toBe("glide");
    expect(glideMotion({ ...still, underway: true })).toBe("keep");
  });

  test("tells two places apart", () => {
    const box = { x: 0, y: 8, width: 200, height: 32 };
    expect(sameBox(box, { ...box })).toBe(true);
    expect(sameBox(box, { ...box, height: 48 })).toBe(false);
    expect(sameBox(undefined, box)).toBe(false);
  });

  describe("comes and goes by the side the pointer crossed", () => {
    const row = { x: 0, y: 40, width: 240, height: 32 };

    test("enters by the nearest side", () => {
      expect(nearestEdge(row, 120, 41)).toBe("top");
      expect(nearestEdge(row, 120, 71)).toBe("bottom");
      expect(nearestEdge(row, 1, 56)).toBe("left");
      expect(nearestEdge(row, 239, 56)).toBe("right");
    });

    test("leaves by the side it is past, even when nearer another", () => {
      expect(nearestEdge(row, 2, 80)).toBe("bottom");
      expect(nearestEdge(row, 238, 30)).toBe("top");
      expect(nearestEdge(row, 250, 70)).toBe("right");
    });

    test("folds flat against that side", () => {
      expect(foldedAgainst("top")).toBe("inset(0 0 100% 0)");
      expect(foldedAgainst("bottom")).toBe("inset(100% 0 0 0)");
      expect(foldedAgainst("left")).toBe("inset(0 100% 0 0)");
      expect(foldedAgainst("right")).toBe("inset(0 0 0 100%)");
    });
  });
});
