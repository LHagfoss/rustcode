import { isOwnQueued } from "../state/queue";
import type { QueuedPrompt } from "../state/thread";
import { motionAllowed } from "./sendFlight";

export const REPORT_EXPAND = "rustcode:report-expand";

const NEAR = 48;

/** Where a scroller stands, and the position its content ends at. */
export type ScrollPlace = { top: number; end: number };

/**
 * Whether a list keeps following its end after a scroll event. Layout fires those too: content that
 * shrinks for a frame makes the browser move the view up, and content that grows first moves the
 * end away from a view that stands still. Only the reader moving the view stops the follow.
 */
export function followsEnd(
  following: boolean,
  last: ScrollPlace,
  now: ScrollPlace,
  passive = false,
): boolean {
  if (Math.abs(now.top - now.end) < NEAR) return true;
  const movedByLayout =
    now.top === last.top || (now.top < last.top && (now.end < last.end || (passive && now.end > last.end)));
  return following && (movedByLayout || (now.top > last.top && now.top <= now.end));
}

export function latestBehavior(distance: number, viewport: number, motion = motionAllowed()) {
  if (Math.abs(distance) > viewport) return;
  return motion ? "smooth" : "instant";
}

export function hasSubmission(
  before: { queue: QueuedPrompt[]; answer?: number },
  queue: QueuedPrompt[],
  answer?: number,
): boolean {
  if (answer !== undefined && answer !== before.answer) return true;
  const last = queue.at(-1);
  return !!last && before.queue !== queue && isOwnQueued(last) && !before.queue.some((q) => q.id === last.id);
}

export function hasNewTurn(previous: readonly { id: string }[], current: readonly { id: string }[]): boolean {
  const latest = current.at(-1)?.id;
  if (!latest || latest === previous.at(-1)?.id || previous.some((turn) => turn.id === latest)) return false;
  if (current.length > previous.length) return true;
  const before = new Set(previous.map((turn) => turn.id));
  return current.some((turn) => before.has(turn.id));
}

export function revealKeyboardFocus(container: {
  querySelector(selector: string): Pick<Element, "scrollIntoView"> | null;
}) {
  container
    .querySelector("[data-keyboard-nav] :focus")
    ?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

export function stopLatest(el: Pick<HTMLElement, "scrollTop" | "scrollTo">) {
  el.scrollTo({ top: el.scrollTop, behavior: "instant" });
}
