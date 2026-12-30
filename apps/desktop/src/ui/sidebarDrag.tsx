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
import { advanceDrag, type DragPhase, startDrag, swallowsClick } from "../state/sidebarOrder";
import { SIDEBAR_ROW_GAP } from "../state/sidebarVirtual";
import {
  type DropSlot,
  dropSlot,
  folderGap,
  folderGhost,
  groupEdge,
  layoutTop,
  sectionDrop,
} from "./sidebarDrop";
import "./sidebarDrag.css";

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
const SLIDE_TIMING = "150ms cubic-bezier(0.2, 0.8, 0.2, 1)";
const SLIDE = `transform ${SLIDE_TIMING}`;

interface Press {
  id: string;
  home: DragHome;
  pointerId: number;
  drag: DragPhase;
  top: number;
  contentHeight: number;
  origin: number;
  indices: Map<string, number>;
  observer?: MutationObserver;
  measured?: {
    container: HTMLElement;
    scroll: number;
    rows: { top: number; height: number; index: number }[];
  };
  drop?: { key?: string; index: number };
  edge?: number;
  gapOwner?: HTMLElement;
  shifted: Set<HTMLElement>;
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
  drop,
  rowAttribute = "data-row-id",
  handleSelector,
  dropInto,
  canPair,
}: {
  canPair?: (from: string, to: string) => boolean;
  /** A drop on another project's group (its `data-project-id`): the thread moves there. */
  dropInto?: (id: string, zone: string, index: number) => void;
  rowAttribute?: "data-row-id" | "data-project-id";
  handleSelector?: string;
  /** The list's scrolling element: row boxes and the drop rule are read against it. */
  list: React.RefObject<HTMLElement | null>;
  /** The section a row is drawn in, for the row a press landed on. */
  homeOf: (id: string) => DragHome | undefined;
  /** The section's new order: `id` dropped at `index` of the rows drawn there. */
  drop: (home: DragHome, id: string, index: number) => void;
}) {
  const ghostRef = useRef<HTMLDivElement>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const press = useRef<Press | null>(null);
  const opts = useRef({ list, homeOf, drop, rowAttribute, handleSelector, dropInto, canPair });
  opts.current = { list, homeOf, drop, rowAttribute, handleSelector, dropInto, canPair };

  const controllerRef = useRef<{
    start: (e: ReactPointerEvent) => void;
    abort: () => void;
    unswallow: () => void;
  } | null>(null);

  if (!controllerRef.current) {
    /** One click only: the one a drag would leave behind, never the next press. */
    const unswallow = () => {
      document.removeEventListener("click", swallow, true);
      document.removeEventListener("pointerdown", unswallow, true);
    };
    const swallow = (e: MouseEvent) => {
      if (!e.detail) return;
      e.stopPropagation();
      e.preventDefault();
      unswallow();
    };
    const armSwallow = () => {
      unswallow();
      document.addEventListener("click", swallow, true);
      document.addEventListener("pointerdown", unswallow, true);
    };

    const clearProjection = (p: Press, animate: boolean) => {
      for (const el of p.shifted) {
        if (!animate) el.style.transition = "";
        el.style.transform = "";
      }
      if (!animate) p.shifted.clear();
    };

    const project = (p: Press, listEl: HTMLElement, edge: number, folder: boolean) => {
      const room = p.room + (folder ? 4 : SIDEBAR_ROW_GAP);
      const down = edge > p.top;
      const start = down ? p.top + p.room : edge;
      const end = down ? edge : p.top;
      const moving: HTMLElement[] = [];
      const selector = folder ? "[data-project-id]" : "[data-drag-part]";
      for (const el of listEl.querySelectorAll<HTMLElement>(selector)) {
        if (
          el === p.el ||
          p.el.contains(el) ||
          (!folder &&
            !p.zone &&
            !p.indices.has(el.querySelector<HTMLElement>("[data-row-id]")?.dataset.rowId ?? ""))
        )
          continue;
        if (folder && !p.indices.has(el.dataset.projectId ?? "")) continue;
        const top = layoutTop(el, listEl);
        if (top >= start && top < end) moving.push(el);
      }
      clearProjection(p, true);
      for (const el of moving) {
        p.shifted.add(el);
        el.style.transition = p.reduced ? "none" : SLIDE;
        el.style.transform = `translateY(${down ? -room : room}px)`;
      }
    };

    const clearZone = (zone?: HTMLElement) => {
      zone?.removeAttribute(DROP_INTO_ATTR);
      zone?.removeAttribute("data-gap");
      zone?.style.removeProperty("--drop-start");
      zone?.style.removeProperty("--drop-end");
    };

    const aim = (p: Press) => {
      const { list, homeOf, rowAttribute } = opts.current;
      const listEl = list.current;
      if (!listEl) return;
      const bounds = listEl.getBoundingClientRect();
      const preview = listEl.querySelector<HTMLElement>("[data-drop-preview]");
      const folder = rowAttribute === "data-project-id";
      const outside =
        p.lastX < bounds.left || p.lastX > bounds.right || p.lastY < bounds.top || p.lastY > bounds.bottom;
      const y = p.lastY - bounds.top + listEl.scrollTop;
      let zone: HTMLElement | undefined;
      let key: string | undefined;
      let canReorder = !outside && !p.home.fixed;
      const hits = folder ? [] : document.elementsFromPoint(p.lastX, p.lastY);
      const room = p.room + SIDEBAR_ROW_GAP;
      let displacement = 0;
      if (!folder) {
        zone = hits.find((el): el is HTMLElement => el.matches("[data-project-id], [data-drop-section]"));
        const owner = p.gapOwner;
        const fromLoose = owner?.dataset.projectId === "unassigned";
        const neighbor = fromLoose ? owner.previousElementSibling : owner?.nextElementSibling;
        if (
          !outside &&
          owner &&
          neighbor instanceof HTMLElement &&
          neighbor.hasAttribute("data-thread-folder")
        ) {
          const box = owner.getBoundingClientRect();
          const top = layoutTop(neighbor, listEl);
          const between = fromLoose ? top > p.top && p.lastY < box.top : top < p.top && p.lastY >= box.bottom;
          if (between && p.lastX >= box.left && p.lastX <= box.right) {
            const shift = fromLoose ? -room : room;
            const start = top + shift;
            const end = start + neighbor.offsetHeight;
            if (fromLoose ? y >= end : y < start) zone = owner;
            else if (y >= start && y < end) {
              zone = neighbor;
              displacement = shift;
            }
          }
        }
        const section = zone?.dataset.dropSection;
        if (zone && section) {
          canReorder &&= p.home.key === section;
          key = sectionDrop(p.home.key, section, zone.hasAttribute("data-grouped"));
          if (!key) zone = undefined;
        } else if (zone) {
          key = zone.dataset.projectId;
          if (key === p.homeZone || key?.startsWith("name:")) {
            zone = undefined;
            key = undefined;
          }
        }
        const row = hits.find(
          (el): el is HTMLElement =>
            el instanceof HTMLElement && !!el.dataset.rowId && el.dataset.rowId !== p.id,
        );
        const id = row?.dataset.rowId;
        if (!outside && row && id && opts.current.canPair?.(p.id, id)) {
          const box = row.getBoundingClientRect();
          if (Math.abs(p.lastY - box.top - box.height / 2) < box.height / 4) {
            key = `drop-pair:${id}`;
            zone = row;
          }
        }
      }
      if (zone !== p.zone) {
        clearZone(p.zone);
        p.zone = zone;
        zone?.setAttribute(DROP_INTO_ATTR, "");
        if (zone?.dataset.projectId?.startsWith("drop-") && !p.reduced)
          zone?.animate([{ scale: "0.95" }, { scale: "1" }], { duration: 130, easing: "ease-out" });
      }
      const action = key?.startsWith("drop-");
      const fixed = zone?.closest("[data-fixed]");
      const handle = zone?.dataset.projectId && !action ? zone.querySelector("[data-project-handle]") : null;
      const gapZone = handle || key === "unassigned" ? zone : undefined;
      let slot: DropSlot | undefined;
      let gap: ReturnType<typeof folderGap> | undefined;
      if (zone ? !action && !fixed && !handle?.matches('[aria-expanded="false"]') : canReorder) {
        const container = zone ?? listEl;
        if (p.measured?.container !== container || p.measured.scroll !== listEl.scrollTop) {
          const rows = [];
          const selector = `[${rowAttribute}]`;
          for (const el of container.querySelectorAll<HTMLElement>(selector)) {
            const id = el.getAttribute(rowAttribute)!;
            let index = p.indices.get(id);
            if (zone) {
              const target = homeOf(id);
              if (!target || (target.key !== key && !target.key.endsWith(`:${key}`))) continue;
              index = target.ids.indexOf(id);
            }
            if (index !== undefined)
              rows.push({ top: layoutTop(el, listEl), height: el.offsetHeight, index });
          }
          p.measured = { container, scroll: listEl.scrollTop, rows };
        }
        const { rows } = p.measured;
        const probe = folder ? groupEdge(p.top, p.room, y - p.origin) : y - displacement;
        const fallback = zone ? layoutTop(zone, listEl) + zone.offsetHeight : p.top;
        slot = dropSlot(rows, probe, fallback, folder && probe > p.top);
        const last = rows.at(-1);
        if (gapZone && last) {
          gap = folderGap(slot, last, p.top, p.room, SIDEBAR_ROW_GAP);
        } else if (handle || (!zone && (slot.index === p.from || !last))) slot = undefined;
      }
      const edge = slot && (slot.edge > p.top ? slot.edge - p.room : slot.edge);
      const gapTop = folder ? edge : gap?.top;
      const hold = handle && !slot ? displacement : 0;
      if (!hold) p.gapOwner = gap && (gap.end < 0 ? handle : key === "unassigned") ? zone : undefined;
      if (gapZone) {
        gapZone.toggleAttribute("data-gap", !!gap);
        gapZone.style.setProperty("--drop-start", gap ? `${gap.start}px` : hold ? `${hold}px` : "");
        gapZone.style.setProperty("--drop-end", gap ? `${gap.end}px` : hold ? `${-hold}px` : "");
      }
      p.drop = key ? { key, index: slot?.index ?? 0 } : slot && { index: slot.index };
      if (preview) {
        const glide = gapTop !== undefined && (folder || preview.hasAttribute("data-gap")) && !p.reduced;
        p.el.style.transition = glide ? SLIDE : "";
        preview.style.transition = glide && !preview.hidden ? `top ${SLIDE_TIMING}` : "";
        preview.hidden = !slot || (!zone && !folder);
        preview.toggleAttribute("data-gap", gapTop !== undefined);
        preview.style.height = gapTop !== undefined ? `${p.room}px` : "";
        if (edge !== undefined && (zone || folder)) preview.style.top = `${gapTop ?? edge}px`;
      }
      const projected =
        hold && zone ? layoutTop(zone, listEl) + (hold < 0 ? zone.offsetHeight : 0) : slot?.edge;
      if (projected !== p.edge) {
        if (projected === undefined) clearProjection(p, !handle);
        else project(p, listEl, projected, folder);
        p.edge = projected;
      }
      const target = key?.startsWith("drop-pair:")
        ? zone
        : handle && !slot
          ? (hits.find((el) => el.hasAttribute("data-drag-part") && zone?.contains(el)) ??
            handle.closest("[data-drag-part]"))
          : null;
      return { outside, target, listBottom: bounds.bottom, gapTop };
    };

    const follow = (p: Press) => {
      const placement = aim(p);
      if (!placement) return;
      const { outside, target, listBottom, gapTop } = placement;
      const ghost = ghostRef.current;
      if (ghost) {
        ghost.hidden = !outside && !target;
        ghost.toggleAttribute("data-folder-ghost", !!target);
        p.el.style.visibility = ghost.hidden ? "visible" : "hidden";
      }
      if (ghost && !ghost.hidden) {
        ghost.style.width = "";
        const { width, height } = ghost.getBoundingClientRect();
        const row = target?.getBoundingClientRect();
        const { x, y } = row
          ? folderGhost(p.lastX, row, width, height, listBottom)
          : {
              x: Math.min(p.lastX + 16, window.innerWidth - width - 8),
              y: p.lastY + 16 + height > window.innerHeight ? p.lastY - height - 16 : p.lastY + 16,
            };
        const neighbor =
          target && document.elementFromPoint(x + 1, y + height / 2)?.closest("[data-project-handle]");
        const label = neighbor?.querySelector("[dir=auto]");
        const left = label ? Math.max(x, label.getBoundingClientRect().right + 6) : x;
        if (row && left + width > row.right) ghost.style.width = `${row.right - left}px`;
        ghost.style.transform = `translate3d(${left}px, ${y}px, 0)`;
        return;
      }
      const list = opts.current.list.current;
      if (!list) return;
      const delta = p.lastY - p.drag.y + list.scrollTop - p.scroll0;
      const peers = opts.current.rowAttribute === "data-project-id" ? p.measured?.rows : undefined;
      const last = peers?.at(-1);
      const minTop = Math.min(peers?.[0]?.top ?? 0, p.top);
      const bottom = last ? last.top + last.height : p.contentHeight;
      const dy =
        gapTop !== undefined
          ? gapTop - p.top
          : Math.max(minTop - p.top, Math.min(delta, Math.max(0, bottom - p.top - p.room)));
      const offset = p.top - layoutTop(p.el, list);
      p.el.style.transform = `translate3d(0, ${dy + offset}px, 0)`;
    };

    const onScroll = (event: Event) => {
      const p = press.current;
      if (p && event.target === opts.current.list.current && swallowsClick(p.drag)) follow(p);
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
      for (const id of p.home.ids) if (id !== p.id) p.indices.set(id, p.indices.size);
      flushSync(() => setDraggedId(p.id));
      const list = opts.current.list.current;
      if (list) {
        const top = layoutTop(p.el, list);
        p.scroll0 += top - p.top;
        p.top = top;
        p.contentHeight = list.scrollHeight;
        p.observer = new MutationObserver(() => {
          p.measured = undefined;
          p.edge = undefined;
          clearProjection(p, true);
          follow(p);
        });
        p.observer.observe(list, { childList: true, subtree: true });
      }
      document.addEventListener("scroll", onScroll, true);
      document.body.style.userSelect = "none";
      window.getSelection()?.removeAllRanges();
    };

    const release = (p: Press, suppressClick: boolean) => {
      press.current = null;
      p.observer?.disconnect();
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", abort);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", abort);
      p.capture.removeEventListener("lostpointercapture", abort);
      if (p.frame !== undefined) cancelAnimationFrame(p.frame);
      clearZone(p.zone);
      const preview = opts.current.list.current?.querySelector<HTMLElement>("[data-drop-preview]");
      if (preview) {
        preview.hidden = true;
        preview.style.transition = "";
        preview.removeAttribute("data-gap");
        preview.style.removeProperty("height");
      }
      clearProjection(p, false);
      if (p.capture.hasPointerCapture(p.pointerId)) p.capture.releasePointerCapture(p.pointerId);
      const { style } = p.el;
      style.visibility = "";
      style.transform = "";
      style.zIndex = "";
      style.willChange = "";
      style.transition = "";
      document.body.style.userSelect = "";
      setDraggedId(null);
      if (suppressClick) armSwallow();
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
      p.lastX = e.clientX;
      p.lastY = e.clientY;
      follow(p);
      if (p.frame === undefined) p.frame = requestAnimationFrame(() => edgeScroll(p));
    };

    const onUp = (e: PointerEvent) => {
      const p = press.current;
      if (!p || e.pointerId !== p.pointerId) return;
      const dragged = swallowsClick(p.drag);
      if (dragged && (p.lastX !== e.clientX || p.lastY !== e.clientY)) {
        p.lastX = e.clientX;
        p.lastY = e.clientY;
        aim(p);
      }
      const target = p.drop;
      release(p, dragged);
      if (!dragged || !target) return;
      if (target.key) opts.current.dropInto?.(p.id, target.key, target.index);
      else opts.current.drop(p.home, p.id, target.index);
    };

    const abort = () => {
      const p = press.current;
      if (p) release(p, false);
    };

    const onKey = (e: KeyboardEvent) => {
      const p = press.current;
      if (p && e.key === "Escape") release(p, swallowsClick(p.drag));
    };

    /** A press on a row: a drag if the pointer moves, a click if it does not. */
    const start = (e: ReactPointerEvent) => {
      const {
        rowAttribute: attr,
        handleSelector: selector,
        homeOf: findHome,
        dropInto: onDropInto,
        list: listRef,
      } = opts.current;
      if (e.button !== 0 || !e.isPrimary) return;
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

      const list = listRef.current;
      if (!list) return;
      const el = row.closest<HTMLElement>("[data-drag-part]") ?? row;
      press.current = {
        id,
        home,
        pointerId: e.pointerId,
        drag: startDrag(e.clientX, e.clientY),
        from: home.ids.indexOf(id),
        room: el.offsetHeight,
        top: layoutTop(el, list),
        contentHeight: list.scrollHeight,
        origin: e.clientY - list.getBoundingClientRect().top + list.scrollTop,
        indices: new Map(),
        shifted: new Set(),
        el,
        capture: handle ?? row,
        scroll0: list.scrollTop,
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
