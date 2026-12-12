import { describe, expect, test } from "bun:test";
import { panelSide } from "./cardPopover";

const composerStrip = { card: true, strip: true };
const composerCard = { card: true, strip: false };
const threadInfoRow = { card: false, strip: false };

describe("card popover side", () => {
  test("the composer's strip opens downward only with a menu's worth of room under it", () => {
    expect(panelSide(700, undefined, 300, composerStrip)).toBe("bottom");
    expect(panelSide(700, undefined, 120, composerStrip)).toBe("top");
  });

  test("a composer panel keeps the side it asked for, and shrinks there", () => {
    expect(panelSide(895, "top", 20, composerStrip)).toBe("top");
    expect(panelSide(120, "top", 600, composerCard)).toBe("top");
  });

  test("a Thread info row turns downward when the card leaves no room above it", () => {
    expect(panelSide(195, "top", 700, threadInfoRow)).toBe("bottom");
  });

  test("a Thread info row low in the window still opens upward", () => {
    expect(panelSide(820, "bottom", 60, threadInfoRow)).toBe("top");
    expect(panelSide(820, undefined, 400, threadInfoRow)).toBe("top");
  });
});
