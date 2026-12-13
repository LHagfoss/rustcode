import { describe, expect, test } from "bun:test";
import { glideMotion, hoverBloom, sameBox } from "./glide";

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

  test("blooms from the pointer along its actual diagonal", () => {
    const box = { x: 10, y: 20, width: 200, height: 30 };
    const frames = hoverBloom(box, 15, 23, 3, 4);
    expect(frames[0]?.clipPath).toBe("ellipse(0px 0px at 5px 3px)");
    expect(frames[1]?.clipPath).toBe("ellipse(64px 30px at 23px 27px)");
    expect(hoverBloom(box, 15, 23, 0, 0)).toEqual([]);
  });
});
