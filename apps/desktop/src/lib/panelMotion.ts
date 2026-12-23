/** Duration in ms shared by sidebar, right panel, and project fold transitions. */
export const PANEL_MOTION_MS = 200;

/** Fallback settle delay in ms when `transitionend` does not fire. */
export const PANEL_SETTLE_MS = 240;

export interface SidebarMotionFlags {
  /** Edge peek mode is active only once the sidebar has finished collapsing to 0 width. */
  edgePeek: boolean;
  /** Clip the slot while expanding or collapsing so the fixed-width surface never overlaps main. */
  clipSlot: boolean;
  /** Surface opacity fades with the slot while docked or transitioning. */
  surfaceHidden: boolean;
}

/** Computes coordinated left-sidebar flags so closing settles cleanly into edge peek and reversals stay continuous. */
export function sidebarMotionFlags(
  hidden: boolean,
  settledHidden: boolean,
  animating: boolean,
  resizing: boolean,
): SidebarMotionFlags {
  const edgePeek = hidden && settledHidden;
  const clipSlot = !resizing && !edgePeek && (hidden || animating);
  return {
    edgePeek,
    clipSlot,
    surfaceHidden: hidden && !edgePeek,
  };
}

/** Horizontal slide offset for right-panel tab switches; 0 when opening from closed. */
export function rightPanelTabShift(previousIndex: number, nextIndex: number): number {
  if (previousIndex < 0 || nextIndex < 0 || previousIndex === nextIndex) return 0;
  return nextIndex > previousIndex ? 12 : -12;
}
