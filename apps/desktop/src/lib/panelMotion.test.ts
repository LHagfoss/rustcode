import { describe, expect, test } from "bun:test";
import { rightPanelTabShift, sidebarMotionFlags } from "./panelMotion";

describe("sidebarMotionFlags", () => {
  test("keeps slot clipped during collapse until settled, then enables edge peek", () => {
    expect(sidebarMotionFlags(false, false, false, false)).toEqual({
      edgePeek: false,
      clipSlot: false,
      surfaceHidden: false,
    });

    expect(sidebarMotionFlags(true, false, true, false)).toEqual({
      edgePeek: false,
      clipSlot: true,
      surfaceHidden: true,
    });

    expect(sidebarMotionFlags(true, true, false, false)).toEqual({
      edgePeek: true,
      clipSlot: false,
      surfaceHidden: false,
    });
  });

  test("clips during open and mid-close reversal without enabling edge peek or clipping during resize", () => {
    expect(sidebarMotionFlags(false, true, false, false)).toEqual({
      edgePeek: false,
      clipSlot: true,
      surfaceHidden: false,
    });

    expect(sidebarMotionFlags(false, false, true, false)).toEqual({
      edgePeek: false,
      clipSlot: true,
      surfaceHidden: false,
    });

    expect(sidebarMotionFlags(false, false, true, true)).toEqual({
      edgePeek: false,
      clipSlot: false,
      surfaceHidden: false,
    });
  });
});

describe("rightPanelTabShift", () => {
  test("suppresses horizontal slide when opening from closed and slides directionally between tabs", () => {
    expect(rightPanelTabShift(-1, 0)).toBe(0);
    expect(rightPanelTabShift(0, -1)).toBe(0);
    expect(rightPanelTabShift(1, 1)).toBe(0);
    expect(rightPanelTabShift(0, 2)).toBe(12);
    expect(rightPanelTabShift(3, 1)).toBe(-12);
  });
});
