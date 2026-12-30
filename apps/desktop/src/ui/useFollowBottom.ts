import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import { latestBehavior, type ScrollPlace } from "../lib/followEnd";
import { selecting } from "./transcriptFind";

export function followStep(distance: number, elapsed: number) {
  if (distance <= 1) return distance;
  return Math.min(distance, Math.max(1, distance * (1 - Math.exp(-elapsed / 45))));
}

export function useFollowBottom(
  scroll: RefObject<HTMLDivElement | null>,
  active: RefObject<boolean>,
  pinned: RefObject<boolean>,
  lastPlace: RefObject<ScrollPlace>,
  threadEnd: (el: HTMLDivElement) => number,
) {
  const frame = useRef<number | null>(null);
  const cancel = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);
  useLayoutEffect(() => cancel, [cancel]);

  return useCallback(
    (smooth = false) => {
      const el = scroll.current;
      if (!el) return;
      if (smooth && frame.current !== null) return;
      const end = threadEnd(el);
      const distance = end - el.scrollTop;
      if (!smooth || distance <= 1 || latestBehavior(distance, el.clientHeight) !== "smooth") {
        cancel();
        if (Math.abs(distance) >= 0.5) el.scrollTop = end;
        lastPlace.current = { top: el.scrollTop, end };
        return;
      }
      let previous = performance.now();
      const tick = (now: number) => {
        frame.current = null;
        if (!active.current || !pinned.current || selecting(el) || scroll.current !== el) return;
        const end = threadEnd(el);
        const top = el.scrollTop;
        const distance = end - top;
        const step = followStep(distance, Math.max(1, now - previous));
        previous = now;
        el.scrollTop = top + step;
        lastPlace.current = { top: el.scrollTop, end };
        if (step < distance && el.scrollTop > top) frame.current = requestAnimationFrame(tick);
      };
      frame.current = requestAnimationFrame(tick);
    },
    [active, cancel, lastPlace, pinned, scroll, threadEnd],
  );
}
