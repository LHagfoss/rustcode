// Dragging a thread row to another place in its section (ui/Sidebar.tsx).
//
// A press on a row is still a click until the pointer has moved a few pixels
// (state/sidebarOrder.ts `advanceDrag`): a shiver of the hand opens the thread as it
// always did, a real drag takes the row with the pointer, slides the rows it passes
// aside to open the place it would land in, and arranges the section on release. The
// click a drag leaves behind is swallowed once, so a row that was dragged never also
// opens itself.
//
// Every row moves by its own transform, so the list does not reflow while one is
// dragged. Near the list's top or bottom edge the list scrolls under the pointer, so a
// row can be taken to a place that is not on screen.

import type { PointerEvent as ReactPointerEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { insertIndex } from "../state/headerButtons";
import { advanceDrag, type DragPhase, startDrag, swallowsClick } from "../state/sidebarOrder";

/** What the row being dragged belongs to: the section key it arranges, and the rows drawn there. */
export interface DragHome {
  key: string;
  ids: readonly string[];
  /** The rows follow a sort, not a hand-made order: a drag here can only go into another project. */
  fixed?: boolean;
}

/** Marks a project's group a thread can be dropped into, with the group's key. */
export const DROP_ZONE_ATTR = "data-project-id";
/** Set on the group the pointer would drop the thread into. */
export const DROP_INTO_ATTR = "data-drop-into";

/** How close to the list's top or bottom edge the pointer scrolls it, and how fast at the edge. */
const EDGE = 40;
const MAX_SCROLL_STEP = 14;
/** How fast the rows slide aside. */
const SLIDE = "transform 150ms cubic-bezier(0.2, 0.8, 0.2, 1)";

interface Press {
  id: string;
  home: DragHome;
  pointerId: number;
  drag: DragPhase;
  /** The slot the pointer names, among the rows with this one taken out. */
  index: number | null;
  /**
   * The other rows, in the order the list draws them, with their boxes in the list's scrolling
   * coordinates: read once, since a drag only translates rows and a scroll moves all of them.
   */
  others?: { el: HTMLElement; top: number; height: number; targetIndex: number }[];
  /** Where the dragged row sits among the rows drawn in its section. */
  from: number;
  /** How far a row slides to make room: the dragged row's height. */
  room: number;
  el: HTMLElement;
  /** Keep a header button as the click target when it also serves as the drag handle. */
  capture: Element;
  /** The list's scroll when the press began, so the row stays under the pointer as it scrolls. */
  scroll0: number;
  /** The project group the row is drawn in, if any: dropping it there arranges, not moves. */
  homeZone: string | null;
  /** Another project's group the pointer is over: the drop moves the thread there. */
  zone?: HTMLElement;

  slot?: number;
  reduced?: boolean;
  lastX: number;
  /** The pointer's last height, for the edge scroll that moves the list without a pointer move. */
  lastY: number;
  /** The edge scroll's frame, while one runs. */
  frame?: number;
}

/**
 * The row drag: `start` on the list's `onPointerDown`, `line` drawn in the list while
 * a row is over another place, and `draggedId` for the row that is off its place.
 */
export function useThreadDrag({
  list,
  homeOf,
  enabled,
  drop,
  rowAttribute = "data-row-id",
  handleSelector,
  dropInto,
}: {
  /** A drop on another project's group (its `data-project-id`): the thread moves there. */
  dropInto?: (id: string, zone: string, index: number) => void;
  rowAttribute?: "data-row-id" | "data-project-id";
  handleSelector?: string;
  /** The list's scrolling element: row boxes and the drop rule are read against it. */
  list: React.RefObject<HTMLElement | null>;
  /** The section a row is drawn in, for the row a press landed on. */
  homeOf: (id: string) => DragHome | undefined;
  /** False while a search narrows the list: a drag arranges what the section draws itself. */
  enabled: boolean;
  /** The section's new order: `id` dropped at `index` of the rows drawn there. */
  drop: (home: DragHome, id: string, index: number) => void;
}) {
  const ghostRef = useRef<HTMLDivElement>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const press = useRef<Press | null>(null);
  const swallowTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const opts = useRef({ list, homeOf, enabled, drop, rowAttribute, handleSelector, dropInto });
  opts.current = { list, homeOf, enabled, drop, rowAttribute, handleSelector, dropInto };

  const controllerRef = useRef<{
    start: (e: ReactPointerEvent) => void;
    abort: () => void;
    unswallow: () => void;
  } | null>(null);

  if (!controllerRef.current) {
    /** One click only: the one a drag would leave behind, never the next press. */
    const unswallow = () => {
      if (swallowTimer.current !== undefined) {
        clearTimeout(swallowTimer.current);
        swallowTimer.current = undefined;
      }
      document.removeEventListener("click", swallow, true);
      document.removeEventListener("pointerdown", unswallow, true);
    };
    const swallow = (e: Event) => {
      e.stopPropagation();
      e.preventDefault();
      unswallow();
    };
    const armSwallow = () => {
      unswallow();
      document.addEventListener("click", swallow, true);
      document.addEventListener("pointerdown", unswallow, true);
      swallowTimer.current = setTimeout(unswallow, 0);
    };

    const rowOf = (id: string) => {
      const { list: listRef, rowAttribute: attr } = opts.current;
      if (attr === "data-project-id" && id.startsWith("row:"))
        return (
          listRef.current?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id.slice(4))}"]`) ?? null
        );
      return (
        Array.from(listRef.current?.querySelectorAll<HTMLElement>(`[${attr}]`) ?? []).find(
          (row) => row.getAttribute(attr) === id,
        ) ?? null
      );
    };

    const showPreview = (preview: HTMLElement, bounds: DOMRect, parent: DOMRect, edge: number) => {
      preview.style.left = `${bounds.left - parent.left + 8}px`;
      preview.style.right = `${parent.right - bounds.right + 8}px`;
      preview.style.top = `${edge - parent.top}px`;
      preview.hidden = false;
    };

    /** The other rows of the section as the pointer sees them, in the list's scrolling coordinates. */
    const othersOf = (p: Press, listEl: HTMLElement) => {
      const box = listEl.getBoundingClientRect();
      const rows: { el: HTMLElement; top: number; height: number; targetIndex: number }[] = [];
      let targetIndex = 0;
      for (const id of p.home.ids) {
        if (id === p.id) continue;
        const el = rowOf(id);
        if (el) {
          const rect = el.getBoundingClientRect();
          rows.push({ el, top: rect.top - box.top + listEl.scrollTop, height: rect.height, targetIndex });
        }
        targetIndex++;
      }
      return rows;
    };

    /**
     * Where the pointer would drop the row: the rows between its place and that one slide aside by
     * its height, so the list shows the gap it would fill.
     */
    const place = (p: Press, clientY: number) => {
      const listEl = opts.current.list.current;
      if (!listEl) return;
      p.others ??= othersOf(p, listEl);
      const y = clientY - listEl.getBoundingClientRect().top + listEl.scrollTop;
      const index = insertIndex(p.others, y);
      if (opts.current.rowAttribute === "data-project-id" && index !== p.from) {
        const panel = listEl.parentElement;
        const preview = panel?.querySelector<HTMLElement>("[data-drop-preview]");
        const down = index > p.from;
        const row = p.others[down ? index - 1 : index];
        if (row && panel && preview) {
          const edge = row.top + (down ? row.height - p.room : 0);
          const bounds = listEl.getBoundingClientRect();
          showPreview(preview, bounds, panel.getBoundingClientRect(), bounds.top + edge - listEl.scrollTop);
        }
      }
      if (index === p.index) return;
      p.index = index;
      p.others.forEach((row, k) => {
        const shift = k < p.from && k >= index ? p.room : k >= p.from && k < index ? -p.room : 0;
        row.el.style.transition = p.reduced ? "none" : SLIDE;
        row.el.style.transform = shift ? `translateY(${shift}px)` : "";
      });
    };

    /** Another project's group under the pointer, looking past the row being carried. */
    const zoneAt = (p: Press) => {
      if (!opts.current.dropInto) return undefined;
      const under = document.elementsFromPoint(p.lastX, p.lastY).find((el) => !p.el.contains(el));
      const zone = under?.closest<HTMLElement>(`[${DROP_ZONE_ATTR}]`) ?? undefined;
      if (zone?.dataset.projectId?.startsWith("name:")) return undefined;
      if (zone) return zone.getAttribute(DROP_ZONE_ATTR) !== p.homeZone ? zone : undefined;
      return undefined;
    };

    const setZone = (p: Press, zone: HTMLElement | undefined) => {
      const space = zone?.dataset.projectId === "drop-loose-space";
      const action = !space && zone?.dataset.projectId?.startsWith("drop-");
      if (p.zone !== zone) {
        p.zone?.removeAttribute(DROP_INTO_ATTR);
        p.zone = zone;
        zone?.setAttribute(DROP_INTO_ATTR, "");
        if (zone && action && !p.reduced)
          zone.animate([{ scale: "0.95" }, { scale: "1" }], { duration: 130, easing: "ease-out" });
      }
      const listEl = opts.current.list.current;
      const panel = listEl?.parentElement;
      const preview = panel?.querySelector<HTMLElement>("[data-drop-preview]");
      const badge = ghostRef.current?.querySelector<HTMLElement>("[data-drop-badge]");
      const label = action ? undefined : zone?.dataset.dropLabel;
      if (badge) badge.textContent = label ? `→ ${label}` : "";
      p.slot = 0;
      if (!zone || action || space) {
        if (preview) preview.hidden = true;
        return;
      }
      const loose = zone.dataset.projectId === "unassigned";
      const container = loose ? (listEl ?? zone) : zone;
      const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-row-id]")).filter((row) =>
        opts.current.homeOf(row.dataset.rowId!)?.key.endsWith(`:${zone.dataset.projectId}`),
      );
      const rects = rows.map((row) => row.getBoundingClientRect());
      const localSlot = insertIndex(rects, p.lastY);
      const targetHome = rows.length ? opts.current.homeOf(rows[0]!.dataset.rowId!) : undefined;
      if (targetHome && rows.length) {
        if (localSlot < rows.length) {
          const idx = targetHome.ids.indexOf(rows[localSlot]!.dataset.rowId!);
          p.slot = idx >= 0 ? idx : localSlot;
        } else {
          const lastIdx = targetHome.ids.indexOf(rows.at(-1)!.dataset.rowId!);
          p.slot = lastIdx >= 0 ? lastIdx + 1 : localSlot;
        }
      } else {
        p.slot = localSlot;
      }
      if (!panel || !preview) return;
      const edge = rects[localSlot]?.top ?? rects.at(-1)?.bottom;
      if (edge === undefined) {
        preview.hidden = true;
        return;
      }
      const bounds = zone.getBoundingClientRect();
      const parent = panel.getBoundingClientRect();
      showPreview(preview, bounds, parent, edge);
    };

    /** Over another project the rows close up again: the drop moves, it does not arrange. */
    const aim = (p: Press, zone: HTMLElement | undefined) => {
      setZone(p, zone);
      const bounds = opts.current.list.current?.getBoundingClientRect();
      const outside = bounds && (p.lastX < bounds.left || p.lastX > bounds.right);
      if (zone || p.home.fixed || outside) {
        if (p.index === null) return;
        p.index = null;
        for (const row of p.others ?? []) {
          row.el.style.transition = p.reduced ? "none" : SLIDE;
          row.el.style.transform = "";
        }
        return;
      }
      place(p, p.lastY);
    };

    /** Carry the row with the pointer, the list's scroll since the press included. */
    const follow = (p: Press) => {
      const zone = zoneAt(p);
      aim(p, zone);
      const ghost = ghostRef.current;
      if (ghost) {
        const x = Math.min(p.lastX + 16, window.innerWidth - ghost.offsetWidth - 8);
        const y =
          p.lastY + 16 + ghost.offsetHeight > window.innerHeight
            ? p.lastY - ghost.offsetHeight - 16
            : p.lastY + 16;
        ghost.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        return;
      }
      const scrolled = (opts.current.list.current?.scrollTop ?? p.scroll0) - p.scroll0;
      const dy = p.lastY - p.drag.y + scrolled;
      p.el.style.transform = `translate3d(0, ${dy}px, 0)`;
    };

    /** Near the list's top or bottom edge, scroll it a step a frame, faster the closer it is. */
    const edgeScroll = (p: Press) => {
      p.frame = undefined;
      const listEl = opts.current.list.current;
      if (!listEl || press.current !== p || p.zone?.dataset.projectId?.startsWith("drop-")) return;
      const box = listEl.getBoundingClientRect();
      if (p.lastX < box.left || p.lastX > box.right) return;
      const above = box.top + EDGE - p.lastY;
      const below = p.lastY - (box.bottom - EDGE);
      const step =
        above > 0
          ? -Math.ceil((Math.min(above, EDGE) / EDGE) * MAX_SCROLL_STEP)
          : below > 0
            ? Math.ceil((Math.min(below, EDGE) / EDGE) * MAX_SCROLL_STEP)
            : 0;
      if (!step) return;
      const before = listEl.scrollTop;
      listEl.scrollTop = before + step;
      if (listEl.scrollTop === before) return;
      follow(p);
      p.frame = requestAnimationFrame(() => edgeScroll(p));
    };

    /** The press became a drag: the row lifts, pointer capture follows it out of the window, and text stops selecting. */
    const lift = (p: Press) => {
      try {
        p.capture.setPointerCapture(p.pointerId);
      } catch {
        // A pointer the browser already dropped has no capture to take; the window still sees it.
      }
      p.capture.addEventListener("lostpointercapture", abort);
      const { style } = p.el;
      style.zIndex = "20";
      style.willChange = "transform";
      p.reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
      style.transition = p.reduced ? "none" : "rotate 120ms ease-out, scale 120ms ease-out";
      if (!p.reduced) style.scale = "1.015";
      if (opts.current.rowAttribute === "data-project-id") {
        flushSync(() => setDraggedId(p.id));
        p.room = p.el.offsetHeight;
      } else {
        style.visibility = "hidden";
        flushSync(() => setDraggedId(p.id));
      }
      document.body.style.userSelect = "none";
      window.getSelection()?.removeAllRanges();
    };

    /**
     * Puts the row back the way it was drawn, whatever else the press did. `landed` is a drop: it
     * leaves one click behind that must not open the row. A cancelled press (Escape, a capture the
     * window took back) leaves none, and a press that never moved is the click itself — in both the
     * swallow goes, so it cannot eat the next press.
     */
    const release = (p: Press, landed: boolean) => {
      press.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", abort);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", abort);
      p.capture.removeEventListener("lostpointercapture", abort);
      if (p.frame !== undefined) cancelAnimationFrame(p.frame);
      setZone(p, undefined);
      // The rows that slid aside go back without sliding: the drop redraws them in their new order.
      for (const row of p.others ?? []) {
        row.el.style.transition = "";
        row.el.style.transform = "";
      }
      if (p.capture.hasPointerCapture(p.pointerId)) p.capture.releasePointerCapture(p.pointerId);
      const { style } = p.el;
      style.visibility = "";
      style.rotate = "";
      style.scale = "";
      style.transform = "";
      style.zIndex = "";
      style.willChange = "";
      style.transition = "";
      document.body.style.userSelect = "";
      setDraggedId(null);
      if (landed) armSwallow();
      else unswallow();
    };

    const onMove = (e: PointerEvent) => {
      const p = press.current;
      if (!p || e.pointerId !== p.pointerId) return;
      // The move that crosses the threshold is its own step: from there on every move carries the
      // row, even though the phase stops changing (state/sidebarOrder.ts `advanceDrag`).
      const step = advanceDrag(p.drag, e.clientX, e.clientY);
      p.drag = step.next;
      if (step.began) lift(p);
      if (!swallowsClick(p.drag)) return;
      if (e.cancelable) e.preventDefault();
      if (!p.reduced && e.clientY !== p.lastY)
        p.el.style.rotate = `${Math.sign(e.clientY - p.lastY) * 1.4}deg`;
      p.lastX = e.clientX;
      p.lastY = e.clientY;
      follow(p);
      if (p.frame === undefined) p.frame = requestAnimationFrame(() => edgeScroll(p));
    };

    const onUp = (e: PointerEvent) => {
      const p = press.current;
      if (!p || e.pointerId !== p.pointerId) return;
      if (ghostRef.current && (p.lastX !== e.clientX || p.lastY !== e.clientY)) {
        p.lastX = e.clientX;
        p.lastY = e.clientY;
        aim(p, zoneAt(p));
      }
      const index = p.index;
      const targetIndex =
        index === null
          ? null
          : !p.others?.length
            ? index
            : index < p.others.length
              ? p.others[index]!.targetIndex
              : p.others.at(-1)!.targetIndex + 1;
      const zone = p.zone?.getAttribute(DROP_ZONE_ATTR);
      const slot = p.slot ?? 0;
      const dragged = swallowsClick(p.drag);
      release(p, dragged);
      if (!dragged) return;
      if (zone) opts.current.dropInto?.(p.id, zone, slot);
      else if (targetIndex !== null && !p.home.fixed) opts.current.drop(p.home, p.id, targetIndex);
    };

    const abort = () => {
      const p = press.current;
      if (p) release(p, false);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") abort();
    };

    /** A press on a row: a drag if the pointer moves, a click if it does not. */
    const start = (e: ReactPointerEvent) => {
      const {
        enabled: isEnabled,
        rowAttribute: attr,
        handleSelector: selector,
        homeOf: findHome,
        dropInto: onDropInto,
        list: listRef,
      } = opts.current;
      if (!isEnabled || e.button !== 0 || !e.isPrimary) return;
      // A press the window never ended (its release went somewhere it could not see) must not keep
      // the list from starting another: one press at a time is all a primary pointer can have.
      if (press.current) abort();
      // A modified press is the list's own: ⌘-click picks, ⇧-click takes a range.
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const row = target?.closest<HTMLElement>(`[${attr}]`);
      if (!row || !target) return;
      const handle = selector ? target.closest(selector) : null;
      if (selector && !handle) return;
      // A control inside the row (its own actions, a linked thread) answers its press itself.
      const control = target.closest("button, a, input, textarea, select");
      if (control && control !== row && control !== handle) return;
      const id = row.getAttribute(attr);
      if (!id) return;
      const home = findHome(id);
      if (!home || ((home.ids.length < 2 || home.fixed) && !onDropInto)) return;

      const drawn = home.ids.filter((other) => other === id || rowOf(other));
      press.current = {
        id,
        home,
        pointerId: e.pointerId,
        drag: startDrag(e.clientX, e.clientY),
        index: null,
        from: Math.max(0, drawn.indexOf(id)),
        room: row.getBoundingClientRect().height,
        el: row,
        capture: handle ?? row,
        scroll0: listRef.current?.scrollTop ?? 0,
        homeZone: row.parentElement?.closest(`[${DROP_ZONE_ATTR}]`)?.getAttribute(DROP_ZONE_ATTR) ?? null,
        lastX: e.clientX,
        lastY: e.clientY,
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", abort);
      window.addEventListener("keydown", onKey);
      // A window that goes away mid-drag (⌘-Tab) never sends its pointerup.
      window.addEventListener("blur", abort);
    };

    controllerRef.current = { start, abort, unswallow };
  }

  const controller = controllerRef.current;
  useEffect(
    () => () => {
      controller.abort();
      controller.unswallow();
    },
    [controller],
  );

  return { start: controller.start, preview: ghostRef, draggedId };
}
