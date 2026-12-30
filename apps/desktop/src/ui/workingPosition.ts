import { type RefObject, useLayoutEffect } from "react";
import { ARRIVAL_MS, FEEDBACK_MS, snappyEasing } from "../lib/chatMotion";
import { motionAllowed } from "../lib/sendFlight";

export function workingTravel(previous: number, top: number, remaining: number) {
  return Math.max(-40, Math.min(40, previous + remaining - top));
}

export function useWorkingPosition(ref: RefObject<HTMLElement | null>, active: boolean) {
  useLayoutEffect(() => {
    if (!active || !motionAllowed()) return;
    const row = ref.current;
    const flow = row?.offsetParent;
    const viewport = row?.closest<HTMLElement>("[data-thread-id]");
    if (!row || !flow || !viewport) return;
    const inner = flow.parentElement;
    let previous = row.getBoundingClientRect().top;
    let motion: Animation | undefined;
    const observer = new ResizeObserver(() => {
      if (!row.isConnected) return;
      if (
        viewport.scrollHeight > viewport.clientHeight &&
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 1
      ) {
        motion?.cancel();
        previous = row.getBoundingClientRect().top;
        return;
      }
      const remaining =
        motion?.playState === "running" ? new DOMMatrix(getComputedStyle(row).transform).m42 : 0;
      const top = row.getBoundingClientRect().top - remaining;
      if (Math.abs(previous - top) < 0.5) return;
      const travel = workingTravel(previous, top, remaining);
      previous = top;
      motion?.cancel();
      if (Math.abs(travel) < 0.5 || !motionAllowed()) return;
      motion = row.animate([{ transform: `translateY(${travel}px)` }, { transform: "none" }], {
        duration: ARRIVAL_MS,
        easing: snappyEasing(row),
      });
    });
    observer.observe(flow);
    if (inner) observer.observe(inner);
    return () => {
      observer.disconnect();
      motion?.cancel();
      const bounds = row.getBoundingClientRect();
      const clip = viewport.getBoundingClientRect();
      if (bounds.top < clip.top || bounds.bottom > clip.bottom) return;
      queueMicrotask(() => {
        if (!viewport.isConnected || viewport.getAttribute("aria-busy") !== "false" || !bounds.height) return;
        const copy = row.cloneNode(true) as HTMLElement;
        copy.inert = true;
        copy.setAttribute("aria-hidden", "true");
        const canvas = row.querySelector("canvas");
        if (canvas) copy.querySelector("canvas")?.getContext("2d")?.drawImage(canvas, 0, 0);
        Object.assign(copy.style, {
          position: "fixed",
          left: `${bounds.left}px`,
          top: `${bounds.top}px`,
          pointerEvents: "none",
        });
        document.body.append(copy);
        const fade = copy.animate([{ opacity: 1 }, { opacity: 0 }], FEEDBACK_MS);
        fade.oncancel = fade.onfinish = () => copy.remove();
      });
    };
  }, [ref, active]);
}
