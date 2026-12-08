import { useLayoutEffect, useRef } from "react";
import { SIDEBAR_ROW_RADIUS } from "./sidebarRowStyle";

/**
 * The fill of the open or hovered row: one layer over the nav rows and the thread list that
 * follows the list as it scrolls and is clipped to it. The open row's fill slides between rows;
 * the hover fill lands under the pointer at once, since one that trails it reads as lag.
 */
export function SidebarSelection({ hover = false }: { hover?: boolean }) {
  const highlight = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const pill = highlight.current;
    const list = pill?.parentElement;
    if (!pill || !list) return;
    let hovered: HTMLElement | null = null;
    let previous: HTMLElement | null = null;
    let frame = 0;

    const measure = (scrolling = false) => {
      if (hover && !hovered && pill.hidden) return;
      const row = hover
        ? hovered?.closest<HTMLElement>("[data-sidebar-hover]")
        : list.querySelector<HTMLElement>("[data-sidebar-current]");
      const target = row && list.contains(row) && !row.closest('[data-fold="closed"]') ? row : null;
      pill.hidden = !target;
      if (hover) {
        const current = "[data-sidebar-current]";
        pill.style.opacity = target?.matches(current) || target?.querySelector(current) ? "0" : "";
      }
      if (!target) {
        previous = null;
        return;
      }
      if (target !== previous) pill.dataset.sliding = String(previous !== null);
      else if (scrolling) pill.dataset.sliding = "false";
      const bounds = target.getBoundingClientRect();
      const origin = list.getBoundingClientRect();
      const viewport = target.closest("[data-sidebar-scroll]")?.getBoundingClientRect();
      const clipTop = viewport ? Math.max(0, viewport.top - bounds.top) : 0;
      const clipBottom = viewport ? Math.max(0, bounds.bottom - viewport.bottom) : 0;
      pill.style.clipPath = clipTop || clipBottom ? `inset(${clipTop}px 0 ${clipBottom}px 0)` : "";
      pill.style.width = `${bounds.width}px`;
      pill.style.height = `${bounds.height}px`;
      pill.style.transform = `translate(${bounds.left - origin.left}px, ${bounds.top - origin.top}px)`;
      previous = target;
    };

    const scheduleMeasure = () => {
      if (frame || (hover && !hovered && pill.hidden)) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };

    const onPointer = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const next = event.type === "pointerout" ? event.relatedTarget : event.target;
      const row = next instanceof Element ? next.closest<HTMLElement>("[data-sidebar-hover]") : null;
      if (row === hovered) return;
      if (
        !row &&
        next instanceof Element &&
        next.closest("[data-sidebar-scroll], [data-sidebar-hover-group]") &&
        next.contains(hovered)
      )
        return;
      hovered = row && list.contains(row) ? row : null;
      measure();
    };
    const resize = new ResizeObserver(scheduleMeasure);
    const onScroll = () => measure(true);
    const observe = () => {
      resize.disconnect();
      resize.observe(list);
      for (const scroller of list.querySelectorAll("[data-sidebar-scroll], [data-sidebar-scroll] > *"))
        resize.observe(scroller);
      for (const fold of list.querySelectorAll("[data-fold]")) resize.observe(fold);
      measure();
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
      attributeFilter: ["data-sidebar-current", "data-sidebar-hover", "data-fold"],
    });
    list.addEventListener("scroll", onScroll, { capture: true, passive: true });
    list.addEventListener("animationend", scheduleMeasure);
    list.addEventListener("transitionend", scheduleMeasure);
    if (hover) {
      list.addEventListener("pointerover", onPointer);
      list.addEventListener("pointerout", onPointer);
    }
    observe();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      list.removeEventListener("scroll", onScroll, { capture: true });
      list.removeEventListener("animationend", scheduleMeasure);
      list.removeEventListener("transitionend", scheduleMeasure);
      if (hover) {
        list.removeEventListener("pointerover", onPointer);
        list.removeEventListener("pointerout", onPointer);
      }
      resize.disconnect();
      mutations.disconnect();
    };
  }, [hover]);

  return (
    <span
      ref={highlight}
      hidden
      aria-hidden
      className={`pointer-events-none absolute top-0 left-0 ${SIDEBAR_ROW_RADIUS} ${hover ? "bg-fill" : "bg-fill-strong duration-150 motion-safe:data-[sliding=true]:transition-[transform,width,height] ease-snappy"}`}
    />
  );
}
