// Trackpad haptics (src-tauri `haptic`, NSHapticFeedbackManager): felt only
// on a Force Touch trackpad with a finger on it, and only in the macOS app.
// Settings › General turns them off.

import { isTauri } from "../acp/transport";
import { shellCall } from "./shell";
import { readFlag, readStorage, writeFlag, writeStorage } from "./storage";

const KEY = "rustcode.haptics";
const PROFILE_KEY = "rustcode.haptics.profile";

export type HapticKind = "generic" | "alignment" | "level";

export type HapticProfile = "subtle" | "crisp" | "tactile";

export type HapticIntent =
  | "send"
  | "stop"
  | "hoverAction"
  | "toggle"
  | "dragCross"
  | "step"
  | "edge"
  | "pick"
  | "copy";

export type HapticStep = HapticKind | readonly [HapticKind, number, HapticKind];

/** Felt on a Force Touch trackpad, until the user turns them off (Settings › General). */
export const HAPTICS_DEFAULT = true;

/** Default haptic feel profile: snappy detents across controls plus Send hover. */
export const HAPTIC_PROFILE_DEFAULT: HapticProfile = "crisp";

const PROFILE_MAP: Record<HapticProfile, Record<HapticIntent, HapticStep | null>> = {
  subtle: {
    send: "generic",
    stop: "level",
    hoverAction: null,
    toggle: "alignment",
    dragCross: "alignment",
    step: "level",
    edge: "alignment",
    pick: "alignment",
    copy: "alignment",
  },
  crisp: {
    send: "generic",
    stop: "level",
    hoverAction: "alignment",
    toggle: "alignment",
    dragCross: "alignment",
    step: "level",
    edge: "generic",
    pick: "alignment",
    copy: "alignment",
  },
  tactile: {
    send: ["alignment", 55, "generic"],
    stop: "generic",
    hoverAction: "alignment",
    toggle: "generic",
    dragCross: "level",
    step: "level",
    edge: "generic",
    pick: "level",
    copy: ["alignment", 50, "alignment"],
  },
};

export function hapticsEnabled(): boolean {
  return readFlag(KEY, HAPTICS_DEFAULT);
}

export function setHaptics(on: boolean) {
  // Not persisted in a private window.
  writeFlag(KEY, on);
}

export function hapticProfile(): HapticProfile {
  const raw = readStorage(PROFILE_KEY);
  if (raw === "subtle" || raw === "crisp" || raw === "tactile") return raw;
  return HAPTIC_PROFILE_DEFAULT;
}

export function setHapticProfile(profile: HapticProfile) {
  writeStorage(PROFILE_KEY, profile);
}

/** Resolves the configured haptic step for an interaction under a given profile. */
export function resolveHaptic(
  intent: HapticIntent,
  profile: HapticProfile = hapticProfile(),
): HapticStep | null {
  return PROFILE_MAP[profile][intent];
}

let last = 0;

function fireRaw(kind: HapticKind) {
  void shellCall("haptic", { kind }).catch(() => undefined);
}

/** Plays one raw pattern or a two-tap sequence, respecting the 40 ms burst gate. */
export function playHapticStep(step: HapticStep) {
  if (!isTauri() || !hapticsEnabled()) return;
  const now = performance.now();
  if (now - last < 40) return;
  last = now;
  if (typeof step === "string") {
    fireRaw(step);
    return;
  }
  const [first, delayMs, second] = step;
  fireRaw(first);
  window.setTimeout(() => {
    if (hapticsEnabled()) fireRaw(second);
  }, delayMs);
}

/** One tap; repeats within 40 ms (a burst of hovers) are dropped. */
export function haptic(kind: HapticKind = "generic") {
  playHapticStep(kind);
}

/** Plays the haptic mapped to `intent` in the active profile. */
export function hapticEvent(intent: HapticIntent) {
  const step = resolveHaptic(intent);
  if (step) playHapticStep(step);
}
