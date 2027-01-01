/** The side a toast leaves by: the window edge nearest its corner. */
export type ToastEdge = "left" | "right" | "top";

/** Less travel than this, end to end, is a click on the card rather than a drag. */
export const TOAST_CLICK_PX = 10;
/** How far a release is carried on by its own speed when deciding whether the card leaves. */
export const TOAST_CARRY_MS = 140;
/** The card leaves once its carried distance passes this share of its size, within these bounds. */
export const TOAST_LEAVE_SHARE = 0.36;
export const TOAST_LEAVE_MIN = 28;
export const TOAST_LEAVE_MAX = 96;
/** Moving back this fast at the release, in px/ms, keeps the card however far out it is. */
export const TOAST_RETURN_SPEED = 0.1;
/** A pull away from the edge only gives this much. */
export const TOAST_GIVE = 14;
/** The release speed is read from the last stretch of the drag. */
export const TOAST_SPEED_WINDOW_MS = 80;

export function toastEdge(position: string): ToastEdge {
  return position.endsWith("left") ? "left" : position.endsWith("right") ? "right" : "top";
}

/** How far a movement goes towards the edge; negative is away from it. */
export function towardsEdge(edge: ToastEdge, dx: number, dy: number): number {
  return edge === "right" ? dx : edge === "left" ? -dx : -dy;
}

/** The CSS `translate` that puts a card `out` px towards its edge. */
export function edgeTranslate(edge: ToastEdge, out: number): string {
  return edge === "right" ? `${out}px 0px` : edge === "left" ? `${-out}px 0px` : `0px ${-out}px`;
}

/** Where the card sits for a pull: under the pointer towards the edge, rubber-banded away from it. */
export function follow(pull: number): number {
  return pull >= 0 ? pull : -TOAST_GIVE * (1 - Math.exp(pull / TOAST_GIVE));
}

/** The pull that puts the card at `out`, so a press mid spring-back picks it up where it is. */
export function unfollow(out: number): number {
  return out >= 0 ? out : TOAST_GIVE * Math.log(1 + Math.max(out, 1 - TOAST_GIVE) / TOAST_GIVE);
}

export interface PullSample {
  at: number;
  pull: number;
}

/** The speed towards the edge, in px/ms, over the last stretch before `now`. */
export function releaseSpeed(samples: readonly PullSample[], now: number): number {
  const recent = samples.filter((sample) => now - sample.at <= TOAST_SPEED_WINDOW_MS);
  const first = recent[0];
  const last = recent[recent.length - 1];
  if (!first || !last || last === first) return 0;
  return (last.pull - first.pull) / Math.max(1, now - first.at);
}

/** Whether a release lets the card go: where its speed would carry it, unless it was coming back. */
export function leaves(pull: number, speed: number, size: number): boolean {
  if (pull <= 0 || speed < -TOAST_RETURN_SPEED) return false;
  const enough = Math.min(TOAST_LEAVE_MAX, Math.max(TOAST_LEAVE_MIN, size * TOAST_LEAVE_SHARE));
  return pull + speed * TOAST_CARRY_MS > enough;
}

/** How long the rest of the way out takes, so the card keeps the speed it was let go at. */
export function throwMs(distance: number, speed: number): number {
  return Math.round(Math.min(220, Math.max(120, distance / Math.max(speed, 0.1))));
}

/** The card thins out as it goes, without ever vanishing under the pointer. */
export function dragOpacity(pull: number, size: number): number {
  return 1 - 0.6 * Math.min(1, Math.max(0, pull) / Math.max(1, size));
}

/** A press and release this close together is a click on the card. */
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
