import { useLayoutEffect, useRef } from "react";
import { type GlideBox, glideMotion, hoverBloom, relativeBox, sameBox } from "../state/glide";
import { cx } from "./primitives";

const ROW = "[data-glide-row]";
const CURRENT = "[data-glide-current]:not([inert])";
const CURRENT_PILL = '[data-glide-pill="current"]';

const GLIDE_MS = 220;
/** How long the pointer may be between two rows before the hover fill goes. */
const GAP_MS = 80;
/** How long after its last scroll a list answers the pointer again. */
const SCROLL_REST_MS = 120;
const stillMotion = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? true;

class Pill {
  row: HTMLElement | null = null;
  #box?: GlideBox;
  #until = 0;

  constructor(readonly el: HTMLElement) {}

  moveTo(row: HTMLElement, box: GlideBox) {
    const now = performance.now();
    const motion = glideMotion({
      shown: this.row !== null,
      sameRow: this.row === row,
      moved: !sameBox(this.#box, box),
      underway: now < this.#until,
    });
    this.row = row;
    if (motion === "keep") return;
    if (motion === "glide" && !sameBox(this.#box, box)) this.#until = now + GLIDE_MS;
    this.#draw(box, motion === "glide");
  }

  startFrom(row: HTMLElement, box: GlideBox) {
    this.row = row;
    this.#until = performance.now() + GLIDE_MS;
    this.#draw(box, false);
    void this.el.offsetWidth;
  }

  show(on: boolean) {
    const value = String(on);
    if (this.el.dataset.shown !== value) this.el.dataset.shown = value;
  }

  hide() {
    if (!this.row) return;
    this.row = null;
    this.el.dataset.left = String(performance.now());
    this.show(false);
  }

  /** Where it is on screen, while it shows or has only just gone. */
  trail(): DOMRect | undefined {
    const left = performance.now() - Number(this.el.dataset.left ?? Number.NEGATIVE_INFINITY);
    return this.el.dataset.shown === "true" || left < GLIDE_MS ? this.el.getBoundingClientRect() : undefined;
  }

  #draw(box: GlideBox, glide: boolean) {
    this.#box = box;
    const { style, dataset } = this.el;
    dataset.glide = String(glide);
    style.translate = `${box.x}px ${box.y}px`;
    style.width = `${box.width}px`;
    style.height = `${box.height}px`;
  }
}

/** Where a row's fill goes: the whole row, or from its `data-glide-inset` on. */
const fillBox = (origin: DOMRect, row: HTMLElement, layer: HTMLElement): GlideBox => {
  const box = relativeBox(origin, row.getBoundingClientRect(), layer.offsetWidth, layer.offsetHeight);
  const inset = Number(row.closest<HTMLElement>(ROW)?.dataset.glideInset ?? 0);
  return { ...box, x: box.x + inset, width: box.width - inset };
};

const PILL =
  "absolute top-0 left-0 opacity-0 ease-snappy will-change-[translate] transition-[opacity,scale,background-color] data-[shown=true]:opacity-100 motion-safe:data-[glide=true]:transition-[translate,width,height,opacity,scale,background-color] motion-safe:data-[pressed=true]:scale-[0.985]";

/**
 * The fills of a list's rows: one that glides to the row under the pointer and one that glides to
 * the open row. The first child of the list's positioned content, which it fills, so both move with
 * the content as it scrolls. `data-glide-inset` starts a row's fill that many pixels in. The rows are `data-glide-row` and the open one is (or holds)
 * `data-glide-current`; a `data-glide-group` around several lists lets the open row's fill fly from
 * one list to the other. Layout is read when the pointer reaches another row or the rows change,
 * once a frame, and never as the list scrolls; nothing here renders.
 */
export function GlideHighlight({
  radius,
  bloom = false,
  hoverFill = "bg-fill",
  currentFill = "bg-fill-strong",
  clip,
  currentTestId,
}: {
  radius: string;
  bloom?: boolean;
  hoverFill?: string;
  currentFill?: string;
  /** In a scrolling list: a fill never lengthens what it scrolls. */
  clip?: boolean;
  currentTestId?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const layer = ref.current;
    const host = layer?.parentElement;
    const [hoverEl, currentEl] = layer ? (Array.from(layer.children) as HTMLElement[]) : [];
    if (!layer || !host || !hoverEl || !currentEl) return;
    const hover = new Pill(hoverEl);
    const current = new Pill(currentEl);
    let hovered: HTMLElement | null = null;
    let inside = false;
    let x = 0;
    let y = 0;
    let entry: PointerEvent | undefined;
    let reveal: Animation | undefined;
    let frame = 0;
    let rowsChanged = false;
    let gap: ReturnType<typeof setTimeout> | undefined;
    let scrolling: ReturnType<typeof setTimeout> | undefined;

    const rowAt = (target: EventTarget | null) => {
      const row = target instanceof Element ? target.closest<HTMLElement>(ROW) : null;
      return row && host.contains(row) ? row : null;
    };

    const drawCurrent = (origin: DOMRect) => {
      const row = Array.from(host.querySelectorAll<HTMLElement>(CURRENT)).find(
        (el) => !el.closest('[data-fold="closed"]'),
      );
      if (!row) return current.hide();
      const box = fillBox(origin, row, layer);
      if (!current.row) {
        const others = layer.closest("[data-glide-group]")?.querySelectorAll<HTMLElement>(CURRENT_PILL) ?? [];
        for (const el of others) {
          const from = el === currentEl ? undefined : new Pill(el).trail();
          if (from) current.startFrom(row, relativeBox(origin, from, layer.offsetWidth, layer.offsetHeight));
        }
      }
      current.moveTo(row, box);
      current.show(true);
    };

    const drawHover = (origin: DOMRect) => {
      if (hovered && (!hovered.isConnected || !hovered.matches(ROW))) hovered = null;
      if (!hovered) return hover.hide();
      const box = fillBox(origin, hovered, layer);
      const shows = !hovered.matches(CURRENT) && !hovered.querySelector(CURRENT);
      if (hover.row !== hovered || !shows) reveal?.cancel();
      if (entry && !hover.row && shows && !stillMotion() && typeof hoverEl.animate === "function") {
        const sx = layer.offsetWidth > 0 && origin.width > 0 ? origin.width / layer.offsetWidth : 1;
        const sy = layer.offsetHeight > 0 && origin.height > 0 ? origin.height / layer.offsetHeight : 1;
        const frames = hoverBloom(
          box,
          (entry.clientX - origin.left) / sx,
          (entry.clientY - origin.top) / sy,
          entry.movementX,
          entry.movementY,
        );
        if (frames.length)
          reveal = hoverEl.animate(frames, { duration: 260, easing: "cubic-bezier(0.25, 0.65, 0.35, 1)" });
      }
      entry = undefined;
      hover.moveTo(hovered, box);
      hover.show(shows);
    };

    const schedule = (rows: boolean) => {
      if (rows) rowsChanged = true;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const origin = layer.getBoundingClientRect();
        if (!origin.width) return;
        if (rowsChanged) drawCurrent(origin);
        rowsChanged = false;
        drawHover(origin);
      });
    };
    const onRows = () => schedule(true);

    const leave = () => {
      entry = undefined;
      reveal?.cancel();
      clearTimeout(gap);
      gap = undefined;
      hovered = null;
      hover.hide();
    };
    const reach = (row: HTMLElement | null) => {
      if (!row) {
        if (hovered) gap ??= setTimeout(() => leave(), GAP_MS);
        return;
      }
      clearTimeout(gap);
      gap = undefined;
      if (row === hovered) return;
      hovered = row;
      schedule(false);
    };

    const onOver = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      inside = true;
      x = e.clientX;
      y = e.clientY;
      if (scrolling === undefined) reach(rowAt(e.target));
    };
    const onMove = (e: PointerEvent) => {
      if (bloom && hovered && !hover.row && !entry && e.pointerType === "mouse" && !e.buttons) entry = e;
      x = e.clientX;
      y = e.clientY;
    };
    const onLeave = () => {
      inside = false;
      leave();
    };
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node) || !e.target.contains(host)) return;
      leave();
      clearTimeout(scrolling);
      scrolling = setTimeout(() => {
        scrolling = undefined;
        if (inside) reach(rowAt(document.elementFromPoint(x, y)));
      }, SCROLL_REST_MS);
    };

    const onDown = (e: PointerEvent) => {
      const row = e.button === 0 ? rowAt(e.target) : null;
      if (!row || (e.target as Element).closest("[data-row-actions]")) return;
      (current.row && (row === current.row || row.contains(current.row))
        ? currentEl
        : hoverEl
      ).dataset.pressed = "true";
    };
    const onUp = () => {
      delete hoverEl.dataset.pressed;
      delete currentEl.dataset.pressed;
    };

    const resize = new ResizeObserver(onRows);
    const observe = () => {
      resize.disconnect();
      resize.observe(host);
      for (const fold of host.querySelectorAll("[data-fold]")) resize.observe(fold);
    };
    const holdsFold = (node: Node) =>
      node instanceof HTMLElement && (node.matches("[data-fold]") || !!node.querySelector("[data-fold]"));
    const mutations = new MutationObserver((records) => {
      if (records.some((r) => [...r.addedNodes, ...r.removedNodes].some(holdsFold))) observe();
      onRows();
    });
    const onSettled = (e: TransitionEvent | AnimationEvent) => {
      if (layer.contains(e.target as Node)) return;
      if (e instanceof TransitionEvent && !/^(transform|translate|grid-template-rows)$/.test(e.propertyName))
        return;
      onRows();
    };

    mutations.observe(host, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-glide-row", "data-glide-current", "data-fold"],
    });
    host.addEventListener("pointerover", onOver);
    host.addEventListener("pointermove", onMove, { passive: true });
    host.addEventListener("pointerleave", onLeave);
    host.addEventListener("pointerdown", onDown);
    host.addEventListener("transitionend", onSettled);
    host.addEventListener("animationend", onSettled);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    observe();
    onRows();
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(gap);
      clearTimeout(scrolling);
      resize.disconnect();
      mutations.disconnect();
      host.removeEventListener("pointerover", onOver);
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerleave", onLeave);
      host.removeEventListener("pointerdown", onDown);
      host.removeEventListener("transitionend", onSettled);
      host.removeEventListener("animationend", onSettled);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [bloom]);

  return (
    <span
      ref={ref}
      aria-hidden
      className={cx("pointer-events-none absolute inset-0", clip && "overflow-clip")}
    >
      <span
        data-glide-pill="hover"
        data-shown="false"
        className={cx(PILL, "duration-120 data-[pressed=true]:bg-fill-strong", radius, hoverFill)}
      />
      <span
        data-glide-pill="current"
        data-shown="false"
        data-testid={currentTestId}
        className={cx(PILL, "duration-200", radius, currentFill)}
      />
    </span>
  );
}
