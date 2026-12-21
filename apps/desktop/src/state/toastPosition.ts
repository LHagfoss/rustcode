import type { CSSProperties } from "react";
import { usePref } from "./sidebarPrefs";

export const TOAST_POSITION_PREF = "rustcode.toasts.position";

export type ToastPosition = "bottom-right" | "bottom-left" | "top-right" | "top-center";

export const TOAST_POSITIONS: readonly { id: ToastPosition; label: string }[] = [
  { id: "bottom-right", label: "Bottom right" },
  { id: "bottom-left", label: "Bottom left" },
  { id: "top-right", label: "Top right" },
  { id: "top-center", label: "Top center" },
];

export const DEFAULT_TOAST_POSITION: ToastPosition = "bottom-right";

/** A stored position, read leniently: anything unknown is the default. */
export function toastPosition(raw: unknown): ToastPosition {
  return TOAST_POSITIONS.some((p) => p.id === raw) ? (raw as ToastPosition) : DEFAULT_TOAST_POSITION;
}

/** Top positions stack downward and enter from above. */
export function toastFromTop(position: ToastPosition): boolean {
  return position.startsWith("top");
}

export function useToastPosition() {
  const [raw, set] = usePref<string>(TOAST_POSITION_PREF, DEFAULT_TOAST_POSITION);
  return [toastPosition(raw), set as (next: ToastPosition) => void] as const;
}

/** The stack's distance from the panel's edges. */
const TOAST_INSET = 16;
/** At the top, the stack clears the 48px header with an 8px gap. */
const TOAST_TOP = 56;

/** The stack's place in the window for a position. */
function toastAnchorStyle(position: ToastPosition): CSSProperties {
  switch (position) {
    case "bottom-left":
      return { left: TOAST_INSET, bottom: TOAST_INSET };
    case "top-right":
      return { right: TOAST_INSET, top: TOAST_TOP };
    case "top-center":
      return { left: "50%", top: TOAST_TOP, translate: "-50%" };
    default:
      return { right: TOAST_INSET, bottom: TOAST_INSET };
  }
}

const MOBILE_TOAST_TOP = 64;

export function toastPlacement(preference: ToastPosition, mobile: boolean, topOffset = 0) {
  const position = mobile ? "top-center" : preference;
  const style = toastAnchorStyle(position);
  if (mobile) {
    const top = MOBILE_TOAST_TOP + Math.max(0, Math.round(topOffset));
    style.top = `calc(${top}px + env(safe-area-inset-top, 0px))`;
  }
  return { position, style };
}
