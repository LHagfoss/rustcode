const NEAR = 48;

/** Where a scroller stands, and the position its content ends at. */
export type ScrollPlace = { top: number; end: number };

/**
 * Whether a list keeps following its end after a scroll event. Layout fires those too: content that
 * shrinks for a frame makes the browser move the view up, and content that grows first moves the
 * end away from a view that stands still. Only the reader moving the view stops the follow.
 */
export function followsEnd(following: boolean, last: ScrollPlace, now: ScrollPlace): boolean {
  if (Math.abs(now.top - now.end) < NEAR) return true;
  const movedByLayout = now.top === last.top || (now.end < last.end && now.top < last.top);
  return following && movedByLayout;
}

export function hasNewTurn(previous: readonly { id: string }[], current: readonly { id: string }[]): boolean {
  const latest = current.at(-1)?.id;
  return (
    latest !== undefined && latest !== previous.at(-1)?.id && !previous.some((turn) => turn.id === latest)
  );
}
