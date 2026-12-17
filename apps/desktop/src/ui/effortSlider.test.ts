import { describe, expect, test } from "bun:test";
import { effortColor, effortFraction } from "./ModelPickerBody";

describe("effort slider", () => {
  test("tracks the thumb center between stops and clamps captured drags", () => {
    expect([0, 114, 139, 214, 300].map((x) => effortFraction(x, 100, 128, 3))).toEqual([0, 0, 0.25, 1, 1]);
    expect(effortFraction(300, 100, 128, 0)).toBe(0.5);
  });

  test("uses named tiers even when a model offers only some levels", () => {
    expect(new Set(["off", "low", "medium", "high", "xhigh", "max"].map(effortColor)).size).toBe(6);
    expect(["Ultra", "persistent"].map(effortColor)).toEqual([effortColor("max"), effortColor("max")]);
  });
});
