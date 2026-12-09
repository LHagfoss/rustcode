import { useLayoutEffect, useRef } from "react";
import { SIDEBAR_ROW_RADIUS } from "./sidebarRowStyle";

/**
 * The fill of the open row: one layer over the nav rows and the thread list that follows the list
 * as it scrolls and is clipped to it, sliding smoothly between rows. Hover fills are pure CSS on
 * each row so pointer motion never triggers layout reads.
 */
export function SidebarSelection() {
  const highlight = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const pill = highlight.current;
    const list = pill?.parentElement;
    if (!pill || !list) return;
    let previous: HTMLElement | null = null;
    let frame = 0;
    let pendingScroll = false;
    let lastWidth = "";
    let lastHeight = "";
    let lastTransform = "";
    let lastClip = "";

    const measure = (scrolling = false) => {
      if (list.offsetWidth === 0) return;
      const row = list.querySelector<HTMLElement>("[data-sidebar-current]");
      const target = row && list.contains(row) && !row.closest('[data-fold="closed"]') ? row : null;
      if (!target) {
        if (!pill.hidden) pill.hidden = true;
        previous = null;
        return;
      }
      if (pill.hidden) pill.hidden = false;
      if (target !== previous) pill.dataset.sliding = String(previous !== null);
      else if (scrolling) pill.dataset.sliding = "false";
      const bounds = target.getBoundingClientRect();
      const origin = list.getBoundingClientRect();
      const viewport = target.closest("[data-sidebar-scroll]")?.getBoundingClientRect();
      const clipTop = viewport ? Math.max(0, viewport.top - bounds.top) : 0;
      const clipBottom = viewport ? Math.max(0, bounds.bottom - viewport.bottom) : 0;
      const clip = clipTop || clipBottom ? `inset(${clipTop}px 0 ${clipBottom}px 0)` : "";
      const width = `${bounds.width}px`;
      const height = `${bounds.height}px`;
      const transform = `translate3d(${bounds.left - origin.left}px, ${bounds.top - origin.top}px, 0)`;
      if (clip !== lastClip) {
        pill.style.clipPath = clip;
        lastClip = clip;
      }
      if (width !== lastWidth) {
        pill.style.width = width;
        lastWidth = width;
      }
      if (height !== lastHeight) {
        pill.style.height = height;
        lastHeight = height;
      }
      if (transform !== lastTransform) {
        pill.style.transform = transform;
        lastTransform = transform;
      }
      previous = target;
    };

    const scheduleMeasure = (scrolling = false) => {
      if (scrolling) pendingScroll = true;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const wasScroll = pendingScroll;
        pendingScroll = false;
        measure(wasScroll);
      });
    };

    const resize = new ResizeObserver(() => scheduleMeasure());
    const onScroll = () => scheduleMeasure(true);
    const onEvent = () => scheduleMeasure();
    const observe = () => {
      resize.disconnect();
      resize.observe(list);
      for (const scroller of list.querySelectorAll("[data-sidebar-scroll], [data-sidebar-scroll] > *"))
        resize.observe(scroller);
      for (const fold of list.querySelectorAll("[data-fold]")) resize.observe(fold);
      scheduleMeasure();
    };
    const mutations = new MutationObserver((records) => {
      if (
        records.some((record) =>
          [...record.addedNodes, ...record.removedNodes].some(
            (node) =>
              node instanceof HTMLElement &&
              (node.matches("[data-fold]") || node.querySelector("[data-fold]")),
          ),
        )
      )
        observe();
      else scheduleMeasure();
    });
    mutations.observe(list, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-sidebar-current", "data-fold"],
    });
    list.addEventListener("scroll", onScroll, { capture: true, passive: true });
    list.addEventListener("animationend", onEvent);
    list.addEventListener("transitionend", onEvent);
    observe();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      list.removeEventListener("scroll", onScroll, { capture: true });
      list.removeEventListener("animationend", onEvent);
      list.removeEventListener("transitionend", onEvent);
      resize.disconnect();
      mutations.disconnect();
    };
  }, []);

  return (
    <span
      ref={highlight}
      hidden
      aria-hidden
      className={`pointer-events-none absolute top-0 left-0 will-change-transform ${SIDEBAR_ROW_RADIUS} bg-fill-strong duration-150 motion-safe:data-[sliding=true]:transition-[transform,width,height] ease-snappy`}
    />
  );
}
