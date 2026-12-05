import type { SimulatorInput, SimulatorPlatform } from "../state/simulators";

/** A pointer that moves less than this share of the screen is a press, not a swipe. */
const SWIPE_MIN = 0.02;
/** A press held this long is a long press. */
const LONG_PRESS_MS = 500;
const MAX_GESTURE_MS = 10_000;

export interface ScreenPoint {
  x: number;
  y: number;
}

/** Where a pointer falls on the shown screen, as fractions from its top left, kept on the screen. */
export function screenFraction(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
): ScreenPoint | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return { x: clamp((clientX - rect.left) / rect.width), y: clamp((clientY - rect.top) / rect.height) };
}

/** The input a pointer pressed at `from` and released at `to` after `heldMs` stands for. */
export function gestureFor(from: ScreenPoint, to: ScreenPoint, heldMs: number): SimulatorInput {
  const durationMs = Math.round(Math.min(MAX_GESTURE_MS, Math.max(0, heldMs)));
  if (Math.hypot(to.x - from.x, to.y - from.y) >= SWIPE_MIN) {
    return {
      action: "swipe",
      x: from.x,
      y: from.y,
      endX: to.x,
      endY: to.y,
      durationMs: Math.max(100, durationMs),
    };
  }
  if (durationMs >= LONG_PRESS_MS) return { action: "long_press", x: from.x, y: from.y, durationMs };
  return { action: "tap", x: from.x, y: from.y };
}

const KEY_NAMES: Record<string, string> = {
  Enter: "return",
  Backspace: "delete",
  Escape: "escape",
  Tab: "tab",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

/** The input a key pressed over the screen sends, or null for one left to the app (shortcuts). */
export function keyInputFor(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}): SimulatorInput | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  const named = KEY_NAMES[event.key];
  if (named) return { action: "key", key: named };
  if (event.key === " ") return { action: "key", key: "space" };
  if ([...event.key].length === 1) return { action: "type", text: event.key };
  return null;
}

/** The drawn phone: its outer size, the bezel around the screen and the corner radii, in CSS pixels. */
export interface PhoneFit {
  width: number;
  height: number;
  bezel: number;
  radius: number;
  screenRadius: number;
}

/** Share of the phone's width taken by the bezel on each side. */
const BEZEL = 0.035;
/** Share of the phone's width its corner radius takes. */
const RADIUS: Record<SimulatorPlatform, number> = { ios: 0.15, android: 0.1 };

/**
 * The largest phone that fits a `boxWidth`×`boxHeight` area for a screen of
 * `screenWidth`×`screenHeight`, bezel included, or null before either size is known.
 */
export function fitPhone(
  boxWidth: number,
  boxHeight: number,
  screenWidth: number,
  screenHeight: number,
  platform: SimulatorPlatform,
): PhoneFit | null {
  if (boxWidth <= 0 || boxHeight <= 0 || screenWidth <= 0 || screenHeight <= 0) return null;
  const tall = screenHeight / screenWidth;
  const width = Math.floor(Math.min(boxWidth, boxHeight / ((1 - 2 * BEZEL) * tall + 2 * BEZEL)));
  const bezel = Math.max(4, Math.round(width * BEZEL));
  const height = Math.floor((width - 2 * bezel) * tall) + 2 * bezel;
  const radius = Math.round(width * RADIUS[platform]);
  return { width, height, bezel, radius, screenRadius: Math.max(0, radius - bezel) };
}
