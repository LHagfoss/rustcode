/** How far a drag must travel to dismiss the toast. */
export const TOAST_DISMISS_PX = 48;
/** A flick faster than this, in px/ms over the whole drag, dismisses short of 48px. */
export const TOAST_FLICK_SPEED = 0.5;
/** ...but only once it has gone this far, so a fast twitch is not a dismissal. */
export const TOAST_FLICK_PX = 12;
/** Less travel than this, end to end, is a click on the card rather than a drag. */
export const TOAST_CLICK_PX = 10;
export const TOAST_DRAG_MS = 200;
/** The farthest a left pull can carry the card: it resists more the farther it goes. */
export const TOAST_PULL_MAX = 120;
/** Pulled this far, the toast tears off and leaves without waiting for the release. */
export const TOAST_TEAR_PX = 160;
/** A pull to the right only gives this much, then springs back. */
export const TOAST_RIGHT_GIVE = 16;

/** Where the card sits for a pull of `pull` px: elastic, never past its limit either way. */
export function stretch(pull: number): number {
  if (pull < 0) return -TOAST_PULL_MAX * (1 - Math.exp(pull / TOAST_PULL_MAX));
  return TOAST_RIGHT_GIVE * (1 - Math.exp(-pull / TOAST_RIGHT_GIVE));
}

/** The pull that puts the card at `offset`, so a press mid-spring-back picks up where it is. */
export function unstretch(offset: number): number {
  if (offset < 0) return TOAST_PULL_MAX * Math.log(1 + Math.max(offset, 1 - TOAST_PULL_MAX) / TOAST_PULL_MAX);
  return -TOAST_RIGHT_GIVE * Math.log(1 - Math.min(offset, TOAST_RIGHT_GIVE - 1) / TOAST_RIGHT_GIVE);
}

export function dragState(pull: number, ms = Number.POSITIVE_INFINITY) {
  const away = Math.max(0, -pull);
  const flick = away >= TOAST_FLICK_PX && away / Math.max(ms, 1) > TOAST_FLICK_SPEED;
  const tornOff = away >= TOAST_TEAR_PX;
  return { dx: stretch(pull), away, dismiss: away > TOAST_DISMISS_PX || flick || tornOff, tornOff };
}

/** Opacity while dragging: it fades as it is pulled, to 0.2 where it tears off. */
export function dragOpacity(away: number): number {
  return Math.max(0.2, 1 - (0.8 * away) / TOAST_TEAR_PX);
}

/** A press and release this close together is a click on the card: it dismisses. */
export function isClick(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) < TOAST_CLICK_PX;
}

/** A press that starts on a control is a click, never a drag. */
export function startsDrag(target: { closest?: (selector: string) => unknown } | null): boolean {
  return !target?.closest?.("button, a, input, textarea, [role='button'], [role='menuitem']");
}

export interface SelectionDoc {
  documentElement: { style: { userSelect: string; webkitUserSelect?: string } };
  body: { style: { userSelect: string; webkitUserSelect?: string } };
  addEventListener(type: "selectstart", listener: (event: { preventDefault(): void }) => void): void;
  removeEventListener(type: "selectstart", listener: (event: { preventDefault(): void }) => void): void;
}

/**
 * Turns text selection off for the length of a drag and returns the release.
 * The release is idempotent: a pointerup, a pointercancel, a blur and an
 * unmount can all call it, and only the first one does anything.
 */
export function holdSelection(doc: SelectionDoc): () => void {
  const html = doc.documentElement;
  const body = doc.body;
  const before = {
    html: html.style.userSelect,
    htmlWebkit: html.style.webkitUserSelect,
    body: body.style.userSelect,
    bodyWebkit: body.style.webkitUserSelect,
  };
  const block = (event: { preventDefault(): void }) => event.preventDefault();
  html.style.userSelect = "none";
  body.style.userSelect = "none";
  if ("webkitUserSelect" in html.style) html.style.webkitUserSelect = "none";
  if ("webkitUserSelect" in body.style) body.style.webkitUserSelect = "none";
  doc.addEventListener("selectstart", block);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    html.style.userSelect = before.html;
    body.style.userSelect = before.body;
    if ("webkitUserSelect" in html.style) html.style.webkitUserSelect = before.htmlWebkit ?? "";
    if ("webkitUserSelect" in body.style) body.style.webkitUserSelect = before.bodyWebkit ?? "";
    doc.removeEventListener("selectstart", block);
  };
}
