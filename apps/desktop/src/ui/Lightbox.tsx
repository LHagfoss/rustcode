import { snappyEasing } from "../lib/chatMotion";
import { isImeEvent } from "../lib/ime";
import { DISMISS_OVERLAYS } from "../lib/overlays";
import { zoomGestureModifier } from "../lib/platform";
import { motionAllowed } from "../lib/sendFlight";

// A picture opened from the composer or the transcript: over a dimmed, blurred
// backdrop, fit to the window. Esc or a click outside closes it, ←→ and the
// filmstrip step through every picture the chat has on screen. Pinch or primary-modifier scroll zooms at the pointer, a click on the
// picture toggles 2× there, + − 0 zoom from the keyboard, and a zoomed picture
// pans by dragging or scrolling.
//
// Gestures must not wait for a React render: the live view lives in a ref and
// the frame is written to the picture's transform straight from a
// requestAnimationFrame. Only the toolbar's percentage, and the classes that
// depend on zoom, go through state, throttled.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronLeft, ChevronRight, Minus, Plus, X } from "./icons";
import { cx, Pill } from "./primitives";

export interface LightboxImage {
  src: string;
  alt: string;
}

export interface LightboxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface LightboxFlip {
  dx: number;
  dy: number;
  scale: number;
}

export const LIGHTBOX_OPEN_MS = 200;
export const LIGHTBOX_CLOSE_MS = 200;
export const LIGHTBOX_FALLBACK_MS = 140;

/** Parses a computed CSS opacity value without coercing `0` to the fallback. */
export function parseOpacity(raw: string | null | undefined, fallback = 1): number {
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : fallback;
}

/** Whether a non-empty rect intersects the given bounds. */
export function isRectVisible(rect: LightboxRect, bounds: LightboxRect): boolean {
  if (rect.width <= 0 || rect.height <= 0 || bounds.width <= 0 || bounds.height <= 0) return false;
  return (
    rect.left + rect.width > bounds.left &&
    rect.left < bounds.left + bounds.width &&
    rect.top + rect.height > bounds.top &&
    rect.top < bounds.top + bounds.height
  );
}

/** Computes the wrapper transform that maps a centred viewer image onto its thumbnail rect. */
export function computeLightboxFlip(target: LightboxRect, origin: LightboxRect): LightboxFlip | null {
  if (target.width <= 0 || target.height <= 0 || origin.width <= 0 || origin.height <= 0) return null;
  const dx = origin.left + origin.width / 2 - (target.left + target.width / 2);
  const dy = origin.top + origin.height / 2 - (target.top + target.height / 2);
  const scale = Math.max(
    0.05,
    Math.min(1, Math.min(origin.width / target.width, origin.height / target.height)),
  );
  return { dx, dy, scale };
}

interface LightboxState {
  images: LightboxImage[];
  index: number;
  initialIndex: number;
  origin: Element | null;
  root: ParentNode | null;
  closing: boolean;
  session: number;
}

let state: LightboxState | null = null;
let sessionCounter = 0;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

export function openLightbox(
  images: LightboxImage[],
  index = 0,
  origin: Element | null = null,
  root: ParentNode | null = null,
) {
  if (!images.length) return;
  const clamped = Math.max(0, Math.min(index, images.length - 1));
  sessionCounter += 1;
  state = {
    images,
    index: clamped,
    initialIndex: clamped,
    origin,
    root,
    closing: false,
    session: sessionCounter,
  };
  emit();
}

/** Marks an element as holding these pictures, so a chat-wide lightbox can find them in order. */
export const PICTURES_ATTR = "data-rc-pictures";

export function picturesAttr(images: readonly LightboxImage[]): Record<string, string> {
  return { [PICTURES_ATTR]: JSON.stringify(images) };
}

function readPictures(el: Element): LightboxImage[] {
  try {
    const parsed: unknown = JSON.parse(el.getAttribute(PICTURES_ATTR) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((p): p is LightboxImage => typeof p?.src === "string" && typeof p?.alt === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * Every picture marked with `PICTURES_ATTR` under `root`, in reading order, and where the pictures of
 * `own` start among them (-1 when `own` is not under `root`).
 */
export function collectPictures(
  root: ParentNode,
  own: Element | null,
): { images: LightboxImage[]; start: number } {
  const images: LightboxImage[] = [];
  let start = -1;
  for (const el of root.querySelectorAll(`[${PICTURES_ATTR}]`)) {
    if (el === own) start = images.length;
    images.push(...readPictures(el));
  }
  return { images, start };
}

/**
 * Opens `images[index]` among every picture of the chat `from` sits in, so ←→ go on past its own
 * message. Outside a chat it opens just `images`.
 */
export function openChatLightbox(from: Element, images: LightboxImage[], index = 0) {
  const own = from.closest(`[${PICTURES_ATTR}]`);
  const chat = from.closest('[role="log"]');
  if (!own || !chat) return openLightbox(images, index, from);
  const all = collectPictures(chat, own);
  if (all.start < 0 || all.images.length <= images.length) return openLightbox(images, index, from, chat);
  openLightbox(all.images, all.start + index, from, chat);
}

function goTo(index: number) {
  if (!state || state.closing || index === state.index) return;
  state = { ...state, index };
  emit();
}

function close() {
  if (!state || state.closing) return;
  state = { ...state, closing: true };
  emit();
}

function finishClose(session: number, dialogEl: HTMLElement | null) {
  if (!state || state.session !== session) return;
  const origin = state.origin;
  state = null;
  emit();
  if (origin instanceof HTMLElement && origin.isConnected) {
    const active = document.activeElement;
    if (!active || active === document.body || dialogEl?.contains(active)) {
      origin.focus({ preventScroll: true });
    }
  }
}

function step(by: number) {
  if (!state || state.closing) return;
  const n = state.images.length;
  state = { ...state, index: (state.index + by + n) % n };
  emit();
}

function imageMatches(el: Element | null, target: LightboxImage): boolean {
  if (!el?.isConnected) return false;
  const attr = el.getAttribute("src");
  if (attr === target.src) return true;
  const prop = (el as Partial<HTMLImageElement>).src;
  return typeof prop === "string" && prop === target.src;
}

/** Resolves the connected thumbnail element matching the active image, or null when virtualized/mismatched. */
export function resolveOriginElement(current: {
  images: LightboxImage[];
  index: number;
  initialIndex: number;
  origin: Element | null;
  root: ParentNode | null;
}): Element | null {
  const target = current.images[current.index];
  if (!target) return null;
  if (current.index === current.initialIndex && current.origin?.isConnected) {
    const candidate = current.origin.tagName === "IMG" ? current.origin : current.origin.querySelector("img");
    if (imageMatches(candidate, target)) return candidate;
  }
  const root = current.root;
  if (!root || ("isConnected" in root && !root.isConnected)) return null;
  const containers = Array.from(root.querySelectorAll(`[${PICTURES_ATTR}]`));
  const matchingElements: Element[] = [];
  let totalMounted = 0;
  let indexedCandidate: Element | null = null;
  for (const el of containers) {
    const pics = readPictures(el);
    const imgs = Array.from(el.querySelectorAll("img"));
    for (let localIndex = 0; localIndex < pics.length; localIndex += 1) {
      const pic = pics[localIndex];
      const candidate = imgs[localIndex] ?? (el.tagName === "IMG" && localIndex === 0 ? el : null);
      if (pic?.src === target.src && imageMatches(candidate, target) && candidate) {
        matchingElements.push(candidate);
        if (totalMounted + localIndex === current.index) indexedCandidate = candidate;
      }
    }
    totalMounted += pics.length;
  }
  if (totalMounted === current.images.length) return indexedCandidate;
  const occurrences = current.images.filter((image) => image.src === target.src).length;
  if (occurrences === 1 && matchingElements.length === 1) return matchingElements[0] ?? null;
  return null;
}

function visibleOriginRect(current: LightboxState): LightboxRect | null {
  const el = resolveOriginElement(current);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  const bounds: LightboxRect = { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  if (!isRectVisible(rect, bounds)) return null;
  if (current.root instanceof Element && current.root.isConnected) {
    if (!isRectVisible(rect, current.root.getBoundingClientRect())) return null;
  }
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

interface View {
  zoom: number;
  x: number;
  y: number;
}
const FITTED: View = { zoom: 1, x: 0, y: 0 };

export interface PanBounds {
  stageWidth: number;
  stageHeight: number;
  imageWidth: number;
  imageHeight: number;
}

const clampAxis = (value: number, limit: number) => {
  if (limit <= 0) return 0;
  return Math.min(limit, Math.max(-limit, value)) || 0;
};

/**
 * Clamps pan offsets so a zoomed picture cannot be dragged past the stage's edges.
 * Axes where the scaled picture still fits inside the stage stay centred.
 */
export function clampPan(view: View, bounds: PanBounds): View {
  if (view.zoom <= MIN_ZOOM) return FITTED;
  const maxX = Math.max(0, (bounds.imageWidth * view.zoom - bounds.stageWidth) / 2);
  const maxY = Math.max(0, (bounds.imageHeight * view.zoom - bounds.stageHeight) / 2);
  return {
    zoom: view.zoom,
    x: clampAxis(view.x, maxX),
    y: clampAxis(view.y, maxY),
  };
}

/** The easing a discrete action (a button, a key, a double-click) gets; gestures get none. */
const EASE = "transform 120ms var(--ease-snappy, ease-out)";
/** How often a running gesture may push the toolbar's percentage into state. */
const ZOOM_SYNC_MS = 100;
/** Once the wheel has been quiet this long, the toolbar takes the exact zoom. */
const ZOOM_IDLE_MS = 150;

/**
 * Zooms to `zoom` keeping the point at (`px`, `py`), relative to the stage's
 * centre, where it is on screen. Back at 1× the picture recentres.
 */
export function zoomAt(view: View, zoom: number, px: number, py: number): View {
  const next = clampZoom(zoom);
  if (next === MIN_ZOOM) return FITTED;
  const k = next / view.zoom;
  return { zoom: next, x: px - (px - view.x) * k, y: py - (py - view.y) * k };
}

/** More travel than this and a press was a pan, not a click. */
const CLICK_SLOP_PX = 4;

export function Lightbox() {
  const current = useSyncExternalStore(subscribe, () => state);
  const open = current !== null && !current.closing;
  const closing = current?.closing ?? false;
  const session = current?.session;
  // The view the picture is actually at: gestures write it and repaint in a
  // frame, so a wheel or a drag never waits for a render.
  const view = useRef<View>(FITTED);
  // Only what the toolbar and the cursor need, so React renders stay rare.
  const [zoomLevel, setZoomLevel] = useState(MIN_ZOOM);
  const dialog = useRef<HTMLDivElement>(null);
  const scrim = useRef<HTMLDivElement>(null);
  const chrome = useRef<HTMLDivElement>(null);
  const motionWrap = useRef<HTMLDivElement>(null);
  const activeAnims = useRef<Animation[]>([]);
  const stage = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const frame = useRef(0);
  const eased = useRef(false);
  const dragging = useRef<{ x: number; y: number } | null>(null);
  // How far this press travelled: a pan that ends on the picture is not a click on it.
  const pressTravel = useRef(0);
  const zoomSyncedAt = useRef(0);
  const zoomIdle = useRef<ReturnType<typeof setTimeout> | null>(null);
  const index = current?.index;
  const strip = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (index === undefined) return;
    strip.current?.children[index]?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [index]);

  // Writes the live view onto the picture. Runs once per frame, at most.
  const paint = useCallback(() => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
    const el = picture.current;
    if (!el) return;
    const { zoom, x, y } = view.current;
    const transition = eased.current ? EASE : "none";
    if (el.style.transition !== transition) el.style.transition = transition;
    el.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  }, []);

  const schedule = useCallback(() => {
    if (!frame.current) frame.current = requestAnimationFrame(paint);
  }, [paint]);

  const stageContentRect = useCallback(() => {
    const el = stage.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const left = parseFloat(style.paddingLeft) || 0;
    const right = parseFloat(style.paddingRight) || 0;
    const top = parseFloat(style.paddingTop) || 0;
    const bottom = parseFloat(style.paddingBottom) || 0;
    return {
      left: rect.left + left,
      top: rect.top + top,
      width: Math.max(0, el.clientWidth - left - right),
      height: Math.max(0, el.clientHeight - top - bottom),
    };
  }, []);

  const clampView = useCallback(
    (next: View): View => {
      if (next.zoom <= MIN_ZOOM) return FITTED;
      const content = stageContentRect();
      const el = picture.current;
      if (!content || !el) return next;
      return clampPan(next, {
        stageWidth: content.width,
        stageHeight: content.height,
        imageWidth: el.offsetWidth,
        imageHeight: el.offsetHeight,
      });
    },
    [stageContentRect],
  );

  const commit = useCallback(
    (next: View, options?: { eased?: boolean; live?: boolean }) => {
      const clamped = clampView(next);
      view.current = clamped;
      eased.current = options?.eased ?? false;
      schedule();
      if (!options?.live) {
        setZoomLevel(clamped.zoom);
        return;
      }
      // Mid-gesture: catch the toolbar up on a throttle, then exactly once idle.
      const now = performance.now();
      if (now - zoomSyncedAt.current >= ZOOM_SYNC_MS) {
        zoomSyncedAt.current = now;
        setZoomLevel(clamped.zoom);
      }
      if (zoomIdle.current) clearTimeout(zoomIdle.current);
      zoomIdle.current = setTimeout(() => setZoomLevel(view.current.zoom), ZOOM_IDLE_MS);
    },
    [clampView, schedule],
  );

  const centre = useCallback(() => {
    const content = stageContentRect();
    return content
      ? { cx: content.left + content.width / 2, cy: content.top + content.height / 2 }
      : { cx: 0, cy: 0 };
  }, [stageContentRect]);

  const zoomBy = useCallback(
    (factor: number) => commit(zoomAt(view.current, view.current.zoom * factor, 0, 0), { eased: true }),
    [commit],
  );
  const fit = useCallback(() => commit(FITTED, { eased: true }), [commit]);

  const cancelMotion = useCallback(() => {
    for (const anim of activeAnims.current) anim.cancel();
    activeAnims.current = [];
  }, []);

  const restingImageRect = useCallback((): LightboxRect | null => {
    const content = stageContentRect();
    const el = picture.current;
    if (!content || !el || el.offsetWidth <= 0 || el.offsetHeight <= 0) return null;
    return {
      left: content.left + (content.width - el.offsetWidth) / 2,
      top: content.top + (content.height - el.offsetHeight) / 2,
      width: el.offsetWidth,
      height: el.offsetHeight,
    };
  }, [stageContentRect]);

  useLayoutEffect(() => {
    if (!session || closing) return;
    const snap = state;
    const wrap = motionWrap.current;
    const scrimEl = scrim.current;
    const chromeEl = chrome.current;
    if (!snap || !wrap || typeof wrap.animate !== "function") return;
    cancelMotion();
    const ease = snappyEasing(wrap);
    const allowed = motionAllowed();
    const originRect = allowed ? visibleOriginRect(snap) : null;
    const targetRect = originRect ? restingImageRect() : null;
    const flip = originRect && targetRect ? computeLightboxFlip(targetRect, originRect) : null;
    const duration = flip ? LIGHTBOX_OPEN_MS : LIGHTBOX_FALLBACK_MS;
    const fromTransform = flip
      ? `translate(${flip.dx}px, ${flip.dy}px) scale(${flip.scale})`
      : allowed
        ? "scale(0.97)"
        : "none";
    const anims: Animation[] = [
      wrap.animate(
        [
          { transform: fromTransform, opacity: flip ? 0.72 : 0 },
          { transform: "none", opacity: 1 },
        ],
        { duration, easing: ease },
      ),
    ];
    if (scrimEl && typeof scrimEl.animate === "function") {
      anims.push(scrimEl.animate([{ opacity: 0 }, { opacity: 1 }], { duration, easing: ease }));
    }
    if (chromeEl && typeof chromeEl.animate === "function") {
      anims.push(
        chromeEl.animate([{ opacity: 0 }, { opacity: 1 }], { duration: LIGHTBOX_FALLBACK_MS, easing: ease }),
      );
    }
    activeAnims.current = anims;
  }, [session, closing, cancelMotion, restingImageRect]);

  useLayoutEffect(() => {
    if (!session || !closing) return;
    const snap = state;
    const wrap = motionWrap.current;
    const scrimEl = scrim.current;
    const chromeEl = chrome.current;
    if (!snap || !wrap || typeof wrap.animate !== "function") {
      finishClose(session, dialog.current);
      return;
    }
    const wrapStyle = getComputedStyle(wrap);
    const startTransform = wrapStyle.transform === "none" ? "none" : wrapStyle.transform;
    const startOpacity = parseOpacity(wrapStyle.opacity, 1);
    const startScrimOpacity = scrimEl ? parseOpacity(getComputedStyle(scrimEl).opacity, 1) : 1;
    const startChromeOpacity = chromeEl ? parseOpacity(getComputedStyle(chromeEl).opacity, 1) : 1;
    cancelMotion();
    if (view.current.zoom > MIN_ZOOM) fit();
    const ease = snappyEasing(wrap);
    const allowed = motionAllowed();
    const originRect = allowed ? visibleOriginRect(snap) : null;
    const targetRect = originRect ? restingImageRect() : null;
    const flip = originRect && targetRect ? computeLightboxFlip(targetRect, originRect) : null;
    const duration = !allowed ? 100 : flip ? LIGHTBOX_CLOSE_MS : LIGHTBOX_FALLBACK_MS;
    const toTransform = !allowed
      ? "none"
      : flip
        ? `translate(${flip.dx}px, ${flip.dy}px) scale(${flip.scale})`
        : "scale(0.97)";
    const mainAnim = wrap.animate(
      [
        { transform: startTransform, opacity: startOpacity },
        { transform: toTransform, opacity: 0 },
      ],
      { duration, easing: ease, fill: "forwards" },
    );
    const anims: Animation[] = [mainAnim];
    if (scrimEl && typeof scrimEl.animate === "function") {
      anims.push(
        scrimEl.animate([{ opacity: startScrimOpacity }, { opacity: 0 }], {
          duration,
          easing: ease,
          fill: "forwards",
        }),
      );
    }
    if (chromeEl && typeof chromeEl.animate === "function") {
      anims.push(
        chromeEl.animate([{ opacity: startChromeOpacity }, { opacity: 0 }], {
          duration: Math.min(120, duration),
          easing: ease,
          fill: "forwards",
        }),
      );
    }
    activeAnims.current = anims;
    mainAnim.onfinish = () => finishClose(session, dialog.current);
  }, [session, closing, cancelMotion, fit, restingImageRect]);

  // A new picture starts fitted.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `index` is the trigger
  useEffect(() => {
    view.current = FITTED;
    eased.current = false;
    setZoomLevel(MIN_ZOOM);
    paint();
  }, [index, paint]);

  useEffect(
    () => () => {
      if (frame.current) cancelAnimationFrame(frame.current);
      if (zoomIdle.current) clearTimeout(zoomIdle.current);
    },
    [],
  );

  // Fitted, or wherever the view is, as soon as the element exists.
  const attachPicture = useCallback((el: HTMLImageElement | null) => {
    picture.current = el;
    if (!el) return;
    const { zoom, x, y } = view.current;
    el.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  }, []);

  const mounted = current !== null;
  useEffect(() => {
    if (!mounted) return;
    const onKey = (e: KeyboardEvent) => {
      if (isImeEvent(e)) return;
      if (state?.closing) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (e.key === "Escape") close();
      else if (e.key === "ArrowLeft") step(-1);
      else if (e.key === "ArrowRight") step(1);
      else if (e.key === "+" || e.key === "=") zoomBy(1.5);
      else if (e.key === "-") zoomBy(1 / 1.5);
      else if (e.key === "0") fit();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener(DISMISS_OVERLAYS, close);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener(DISMISS_OVERLAYS, close);
    };
  }, [mounted, zoomBy, fit]);

  // Not a React listener: wheel must be non-passive to keep the page from zooming.
  // Registered once per opening, not on every render.
  useEffect(() => {
    if (!open) return;
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = view.current;
      if (zoomGestureModifier(e)) {
        // A trackpad pinch arrives as ctrl+wheel.
        const { cx, cy } = centre();
        const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002));
        commit(zoomAt(v, v.zoom * factor, e.clientX - cx, e.clientY - cy), { live: true });
      } else if (v.zoom > MIN_ZOOM) {
        commit({ zoom: v.zoom, x: v.x - e.deltaX, y: v.y - e.deltaY }, { live: true });
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [open, centre, commit]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => {
      if (view.current.zoom <= MIN_ZOOM) return;
      const clamped = clampView(view.current);
      if (clamped.x === view.current.x && clamped.y === view.current.y) return;
      view.current = clamped;
      eased.current = false;
      schedule();
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, clampView, schedule]);

  const endDrag = useCallback(() => {
    if (!dragging.current) return;
    dragging.current = null;
    setZoomLevel(view.current.zoom);
  }, []);

  if (!current) return null;
  const image = current.images[current.index]!;
  const many = current.images.length > 1;
  const zoomed = zoomLevel > MIN_ZOOM;
  // Solid, not glass: these sit over a picture that moves, and a backdrop blur
  // there would be recomputed on every frame of a pan. The scrim's own blur sits
  // under the picture, over a transcript that holds still.
  const round =
    "absolute flex size-9 items-center justify-center rounded-full bg-surface-2 text-fg shadow-1 hover:bg-surface-3";
  const nav = cx(round, "top-1/2 -translate-y-1/2");
  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal={!closing}
      aria-label={image.alt || "Picture"}
      className={cx("fixed inset-0 z-[60]", closing && "pointer-events-none")}
      data-state={closing ? "closed" : "open"}
    >
      <div ref={scrim} aria-hidden className="rc-lightbox-scrim absolute inset-0" />
      <div
        ref={stage}
        className={cx(
          "absolute inset-0 flex items-center justify-center overflow-hidden p-12",
          many && "pb-32",
        )}
        onMouseDown={(e) => !closing && e.target === e.currentTarget && close()}
      >
        <div
          ref={motionWrap}
          className="pointer-events-none flex size-full items-center justify-center will-change-transform"
        >
          <img
            ref={attachPicture}
            src={image.src}
            alt={image.alt}
            draggable={false}
            decoding="async"
            onPointerDown={(e) => {
              pressTravel.current = 0;
              if (closing || view.current.zoom <= MIN_ZOOM || e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              dragging.current = { x: e.clientX, y: e.clientY };
            }}
            onPointerMove={(e) => {
              const d = dragging.current;
              if (!d) return;
              const v = view.current;
              pressTravel.current += Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y);
              commit({ zoom: v.zoom, x: v.x + e.clientX - d.x, y: v.y + e.clientY - d.y }, { live: true });
              d.x = e.clientX;
              d.y = e.clientY;
            }}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onLostPointerCapture={endDrag}
            onClick={(e) => {
              if (closing || pressTravel.current > CLICK_SLOP_PX) return;
              const { cx: ccx, cy: ccy } = centre();
              const v = view.current;
              commit(v.zoom > MIN_ZOOM ? FITTED : zoomAt(v, 2, e.clientX - ccx, e.clientY - ccy), {
                eased: true,
              });
            }}
            className={cx(
              "pointer-events-auto max-h-full max-w-full rounded-lg object-contain will-change-transform",
              zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
            )}
          />
        </div>
      </div>
      <div ref={chrome} className="pointer-events-none absolute inset-0">
        <button
          type="button"
          aria-label="Close"
          onClick={close}
          className={cx(round, "pointer-events-auto top-6 right-6")}
        >
          <X size={16} />
        </button>
        <div className="pointer-events-auto absolute bottom-5 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-full bg-surface-2 p-1 text-callout text-fg-muted shadow-1">
          <button
            type="button"
            aria-label="Zoom out"
            disabled={!zoomed}
            onClick={() => zoomBy(1 / 1.5)}
            className="flex size-7 items-center justify-center rounded-full hover:bg-fill disabled:opacity-40"
          >
            <Minus size={14} />
          </button>
          <Pill quiet aria-label="Fit to window" className="min-w-[52px] tabular" onClick={fit}>
            {Math.round(zoomLevel * 100)}%
          </Pill>
          <button
            type="button"
            aria-label="Zoom in"
            disabled={zoomLevel >= MAX_ZOOM}
            onClick={() => zoomBy(1.5)}
            className="flex size-7 items-center justify-center rounded-full hover:bg-fill disabled:opacity-40"
          >
            <Plus size={14} />
          </button>
          {many && (
            <span className="border-border border-l px-2 tabular">
              {current.index + 1} / {current.images.length}
            </span>
          )}
        </div>
        {many && (
          <>
            <div
              ref={strip}
              role="tablist"
              aria-label="Pictures"
              className="pointer-events-auto absolute bottom-[68px] left-1/2 flex max-w-[min(720px,80%)] -translate-x-1/2 gap-1.5 overflow-x-auto rounded-xl bg-surface-2 p-1.5 shadow-1 [scrollbar-width:none]"
            >
              {current.images.map((picture, i) => (
                <button
                  key={`${i}:${picture.src.slice(0, 64)}`}
                  type="button"
                  role="tab"
                  aria-selected={i === current.index}
                  aria-label={picture.alt || `Picture ${i + 1}`}
                  onClick={() => goTo(i)}
                  className={cx(
                    "size-11 shrink-0 overflow-hidden rounded-md outline-offset-1 transition-opacity",
                    i === current.index
                      ? "opacity-100 outline-2 outline-accent"
                      : "opacity-55 hover:opacity-100",
                  )}
                >
                  <img src={picture.src} alt="" draggable={false} className="size-full object-cover" />
                </button>
              ))}
            </div>
            <button
              type="button"
              aria-label="Previous picture"
              onClick={() => step(-1)}
              className={cx(nav, "pointer-events-auto left-5")}
            >
              <ChevronLeft size={18} />
            </button>
            <button
              type="button"
              aria-label="Next picture"
              onClick={() => step(1)}
              className={cx(nav, "pointer-events-auto right-5")}
            >
              <ChevronRight size={18} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}
