import { describe, expect, test } from "bun:test";
import { DEFAULT_TOAST_POSITION, toastFromTop, toastPlacement, toastPosition } from "./toastPosition";

describe("toast position", () => {
  test("reads a stored position leniently", () => {
    expect(toastPosition("top-center")).toBe("top-center");
    expect(toastPosition("bottom-left")).toBe("bottom-left");
    expect(toastPosition("middle")).toBe(DEFAULT_TOAST_POSITION);
    expect(toastPosition(undefined)).toBe("bottom-right");
    expect(toastPosition("bottom-right")).toBe("bottom-right");
  });

  test("mobile centers the stack below the safe area regardless of preference", () => {
    expect(toastPlacement("bottom-left", true)).toEqual({
      position: "top-center",
      style: { left: "50%", top: "calc(64px + env(safe-area-inset-top, 0px))", translate: "-50%" },
    });
  });

  test("mobile shifts the stack down to clear top banners and the navigation header", () => {
    expect(toastPlacement("bottom-right", true, 52)).toEqual({
      position: "top-center",
      style: { left: "50%", top: "calc(116px + env(safe-area-inset-top, 0px))", translate: "-50%" },
    });
    expect(toastPlacement("bottom-right", true, -10).style.top).toBe(
      "calc(64px + env(safe-area-inset-top, 0px))",
    );
    expect(toastPlacement("top-center", false, 52).style.top).toBe(56);
  });

  test("desktop keeps the preferred edge and inset", () => {
    expect(toastPlacement("bottom-right", false).style).toEqual({ right: 16, bottom: 16 });
    expect(toastPlacement("bottom-left", false).style).toEqual({ left: 16, bottom: 16 });
    expect(toastPlacement("top-right", false).style).toEqual({ right: 16, top: 56 });
    expect(toastPlacement("top-center", false).style).toEqual({ left: "50%", top: 56, translate: "-50%" });
  });

  test("top positions stack downward", () => {
    expect(toastFromTop("top-right")).toBe(true);
    expect(toastFromTop("top-center")).toBe(true);
    expect(toastFromTop("bottom-right")).toBe(false);
  });
});
