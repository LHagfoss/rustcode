import { describe, expect, it } from "bun:test";
import { parseDevice, parseFrame, parseStatus } from "../state/simulators";
import { fitPhone, gestureFor, keyInputFor, screenFraction } from "./simulatorGestures";

describe("simulator gestures", () => {
  const rect = { left: 100, top: 50, width: 200, height: 400 };

  it("maps a pointer to fractions of the shown screen and keeps it on the screen", () => {
    expect(screenFraction(200, 250, rect)).toEqual({ x: 0.5, y: 0.5 });
    expect(screenFraction(50, 900, rect)).toEqual({ x: 0, y: 1 });
    expect(screenFraction(0, 0, { ...rect, width: 0 })).toBeNull();
  });

  it("reads a still click as a tap, a held one as a long press and a drag as a swipe", () => {
    const at = { x: 0.5, y: 0.5 };
    expect(gestureFor(at, { x: 0.505, y: 0.5 }, 80)).toEqual({ action: "tap", x: 0.5, y: 0.5 });
    expect(gestureFor(at, at, 900)).toEqual({ action: "long_press", x: 0.5, y: 0.5, durationMs: 900 });
    expect(gestureFor(at, { x: 0.5, y: 0.1 }, 40)).toEqual({
      action: "swipe",
      x: 0.5,
      y: 0.5,
      endX: 0.5,
      endY: 0.1,
      durationMs: 100,
    });
    expect(gestureFor(at, { x: 0.5, y: 0.1 }, 60_000)).toMatchObject({ durationMs: 10_000 });
  });

  it("types characters, names editing keys and leaves shortcuts to the app", () => {
    expect(keyInputFor({ key: "a" })).toEqual({ action: "type", text: "a" });
    expect(keyInputFor({ key: "Enter" })).toEqual({ action: "key", key: "return" });
    expect(keyInputFor({ key: "Backspace" })).toEqual({ action: "key", key: "delete" });
    expect(keyInputFor({ key: " " })).toEqual({ action: "key", key: "space" });
    expect(keyInputFor({ key: "c", metaKey: true })).toBeNull();
    expect(keyInputFor({ key: "Shift" })).toBeNull();
  });

  it("fits the whole phone in the panel, by height in a tall panel and by width in a narrow one", () => {
    const tall = fitPhone(400, 600, 540, 1174, "ios");
    expect(tall?.height).toBeLessThanOrEqual(600);
    expect(tall?.width).toBeLessThan(400);
    const narrow = fitPhone(200, 2000, 540, 1174, "android");
    expect(narrow?.width).toBe(200);
    expect(narrow?.height).toBeLessThanOrEqual(2000);
    expect(narrow && narrow.radius < (tall?.radius ?? 0)).toBe(true);
    expect(fitPhone(0, 600, 540, 1174, "ios")).toBeNull();
  });
});

describe("simulator answers", () => {
  it("keeps well-formed devices, status and frames and drops the rest", () => {
    expect(parseDevice({ id: "emulator-5554", name: "Pixel 8", platform: "android", booted: true })).toEqual({
      id: "emulator-5554",
      name: "Pixel 8",
      platform: "android",
      runtime: "",
      booted: true,
      physical: false,
    });
    expect(parseDevice({ id: "x", name: "Watch", platform: "watchos" })).toBeNull();
    expect(parseStatus({ ios: false, iosReason: "needs a Mac", android: true })).toMatchObject({
      ios: false,
      iosReason: "needs a Mac",
      android: true,
      axe: false,
    });
    expect(parseFrame({ data: "abc", width: 540, height: 1174 })).toMatchObject({ data: "abc", width: 540 });
    expect(parseFrame({ width: 1 })).toBeNull();
  });
});
