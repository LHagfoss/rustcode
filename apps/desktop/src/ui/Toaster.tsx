/**
 * Up to three notices (state/toasts.ts keeps the queue), newest in front, in the corner Settings ›
 * Appearance › Toast position picks. At rest the ones behind peek past the front card; the pointer
 * or the keyboard on the stack opens it. ui/ToastCard.tsx draws and moves one card.
 */

import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { composerField } from "../lib/composerField";
import { isImeEvent } from "../lib/ime";
import { observeSize } from "../lib/resize";
import { toastEdge } from "../lib/toastDrag";
import { dismissToast, expireToasts, setToastsPaused, useApp } from "../state/store";
import { toastFromTop, toastPlacement, useToastPosition } from "../state/toastPosition";
import { nextExpiry } from "../state/toasts";
import { PANEL_SHEET_AT } from "../state/viewActions";
import { Bell } from "./iconsExtra";
import { cx } from "./primitives";
import { ToastCard } from "./ToastCard";

/** How far the cards behind the front one peek past its edge, and how much smaller each is. */
const TOAST_PEEK = 5;
const TOAST_SHRINK = 0.05;
/** The hover area reaches this far past the stack, so brushing its edge does not fold it. */
const TOAST_HOVER_SLOP = 12;
const TOAST_GAP = 6;
/** The widest a card gets with the window to itself. */
const TOAST_MAX_WIDTH = 384;
/** Beside the composer, a card wraps to the space there when it has at least this much. */
const TOAST_BESIDE_WIDTH = 200;
const TOAST_CLEARANCE = 16;

/** A popover, menu or dialog over the toast takes Escape and the click first. */
function aboveToasts(): boolean {
  return !!document.querySelector(
    '[data-radix-popper-content-wrapper]:not(:has([role="tooltip"])), [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
  );
}

export function Toaster({
  children,
  contained = false,
  reserveChat = false,
  mobile = false,
  topOffset = 0,
  coveredToastIds,
}: {
  children?: ReactNode;
  contained?: boolean;
  reserveChat?: boolean;
  mobile?: boolean;
  topOffset?: number;
  coveredToastIds?: ReadonlySet<string>;
}) {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.innerWidth <= PANEL_SHEET_AT,
  );
  useEffect(() => {
    const resize = () => setNarrow(window.innerWidth <= PANEL_SHEET_AT);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const overlay = contained && !mobile && (narrow || reserveChat);
  const queued = useApp((s) => s.toasts);
  const toasts = coveredToastIds ? queued.filter((toast) => !coveredToastIds.has(toast.id)) : queued;
  const [preference] = useToastPosition();
  const { position, style } = toastPlacement(preference, mobile, topOffset);
  const fromTop = toastFromTop(position);
  const away = fromTop ? 1 : -1;
  const section = useRef<HTMLElement>(null);
  const [hovering, setHovering] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dragging, setDragging] = useState(false);
  // A window that has never had focus still gets its toasts: only an observed
  // blur (or a hidden document) stops the clock.
  const [active, setActive] = useState(true);
  const [plane, setPlane] = useState<HTMLDivElement | null>(null);
  const connection = useRef<HTMLDivElement>(null);
  const inboxButton = useRef<HTMLButtonElement>(null);
  const inboxId = useId();
  const [besideComposer, setBesideComposer] = useState(false);
  const [beside, setBeside] = useState<number | null>(null);
  const [room, setRoom] = useState(Infinity);
  const [connectionHeight, setConnectionHeight] = useState(0);
  const [inboxOpen, setInboxOpen] = useState(false);
  useLayoutEffect(() => {
    const request = connection.current;
    if (!plane || !request) return;
    const cards = request.parentElement;
    const stack = document.querySelector(".rc-chat-column .rc-lane-stack");
    const measure = () => {
      if (cards && stack) {
        const notice = cards.getBoundingClientRect();
        const lane = stack.getBoundingClientRect();
        setBesideComposer(
          position === "bottom-left"
            ? notice.right + TOAST_CLEARANCE <= lane.left
            : notice.left >= lane.right + TOAST_CLEARANCE,
        );
        const space =
          (position === "bottom-left" ? lane.left - notice.left : notice.right - lane.right) -
          TOAST_CLEARANCE;
        setBeside(position.startsWith("bottom") && space >= TOAST_BESIDE_WIDTH ? Math.floor(space) : null);
      } else {
        setBesideComposer(false);
        setBeside(null);
      }
      setRoom(plane.clientHeight);
      setConnectionHeight(request.offsetHeight);
    };
    measure();
    const stopCards = cards && observeSize(cards, measure);
    const stopStack = stack && observeSize(stack, measure);
    stack?.addEventListener("transitionend", measure);
    const stopPlane = observeSize(plane, measure);
    const stopConnection = observeSize(request, measure);
    return () => {
      stopCards?.();
      stopStack?.();
      stack?.removeEventListener("transitionend", measure);
      stopPlane();
      stopConnection();
    };
  }, [plane, position]);
  // Every card shares one grid cell, so its place in the open stack comes from the measured heights.
  const [heights, setHeights] = useState<Record<string, number>>({});
  const measure = useCallback((id: string, height: number) => {
    setHeights((prev) => (prev[id] === height ? prev : { ...prev, [id]: height }));
  }, []);

  // A card on its way out no longer holds a place: the rest close up while it leaves.
  let stack = 0;
  let live = 0;
  const places = toasts.map((toast) => {
    const place = { rank: live, offset: stack };
    if (!toast.leaving) {
      live++;
      stack += (heights[toast.id] ?? 0) + TOAST_GAP;
    }
    return place;
  });
  const front = toasts.find((toast) => !toast.leaving) ?? toasts[0];
  const frontHeight = heights[front?.id ?? ""] ?? 0;
  const stackHeight = live ? stack - TOAST_GAP : 0;

  // The stack keeps its widest until it empties, so a card leaving never narrows the ones that stay
  // and every × holds its place under a pointer that clears them one by one.
  const maxWidth = Math.min(beside ?? TOAST_MAX_WIDTH, TOAST_MAX_WIDTH);
  const [widest, setWidest] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again when a card comes, goes or changes
  useLayoutEffect(() => {
    const width = section.current?.offsetWidth ?? 0;
    setWidest((prev) => (width ? Math.max(prev, width) : 0));
  }, [toasts, maxWidth]);

  const passFocus = useCallback((id: string) => {
    const live = new Set(
      useApp
        .getState()
        .toasts.filter((toast) => !toast.leaving)
        .map((toast) => toast.id),
    );
    const idOf = (button: HTMLElement) => button.closest("[data-toast]")?.getAttribute("data-toast") ?? "";
    const buttons = [
      ...(section.current?.querySelectorAll<HTMLElement>("[data-toast-dismiss]") ?? []),
    ].filter((button) => live.has(idOf(button)));
    const at = buttons.findIndex((button) => idOf(button) === id);
    const next = buttons[at + 1] ?? buttons[at - 1];
    (next ?? composerField())?.focus();
  }, []);
  const dismiss = useCallback(
    (id: string, keyboard: boolean) => {
      if (keyboard) passFocus(id);
      dismissToast(id);
    },
    [passFocus],
  );

  const inbox = reserveChat ? document.getElementById("chat-notification-inbox") : null;
  const noticesHeight = stackHeight + connectionHeight + (toasts.length && connectionHeight ? TOAST_GAP : 0);
  const compact = !!inbox && noticesHeight > 0 && noticesHeight + TOAST_HOVER_SLOP > room;
  const expanded = compact || hovering || focused || dragging;
  const paused = hovering || focused || dragging || (compact && inboxOpen) || !active;

  useEffect(() => {
    if (!compact) setInboxOpen(false);
  }, [compact]);

  const closeInbox = (e: React.KeyboardEvent) => {
    if (!compact || !inboxOpen || e.defaultPrevented || e.key !== "Escape" || isImeEvent(e.nativeEvent))
      return;
    e.preventDefault();
    setInboxOpen(false);
    inboxButton.current?.focus();
  };

  useEffect(() => {
    const onFocus = () => setActive(true);
    const onBlur = () => setActive(false);
    const onVisibility = () => setActive(document.visibilityState === "visible" && !document.hidden);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    setToastsPaused(paused);
  }, [paused]);
  // The last card went from under the pointer: no pointerleave has to arrive for the next one to
  // count down (the stack itself takes no pointer events).
  useEffect(() => {
    if (!toasts.length) setHovering(false);
  }, [toasts.length]);
  useEffect(() => () => setToastsPaused(false), []);
  // A focused close button goes with its toast; keep the stack from staying paused for a focus
  // that no longer exists (removing a focused element does not always fire blur).
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-check when a toast goes, which takes the focus with it
  useEffect(() => {
    if (focused && !section.current?.contains(document.activeElement)) setFocused(false);
  }, [toasts, focused]);

  // One timer for the whole queue, set to the soonest expiry; a pause clears
  // every expiry, so this schedules nothing while the stack is held.
  const expiry = nextExpiry(queued);
  useEffect(() => {
    if (expiry === null) return;
    const timer = setTimeout(expireToasts, Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [expiry]);

  // Escape dismisses the front toast, after the field's own handler
  // (which can arm Stop) and after an open popover or dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || aboveToasts() || isImeEvent(e)) return;
      const front = useApp.getState().toasts.find((t) => !t.leaving && !coveredToastIds?.has(t.id));
      if (!front) return;
      e.preventDefault();
      dismiss(front.id, !!section.current?.contains(document.activeElement));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [coveredToastIds, dismiss]);

  const aboveComposer = "max(var(--rc-chat-notice-bottom, 16px), var(--rc-chat-drawer-bottom, 0px))";
  const placement = compact
    ? {
        ...style,
        top: fromTop || besideComposer ? 0 : "calc(3.5rem - var(--rc-chat-notice-below, 3.5rem))",
        bottom: undefined,
        maxHeight: "max(100%, 5rem)",
      }
    : reserveChat
      ? { ...style, [fromTop ? "top" : "bottom"]: 0 }
      : style;
  const cards = (
    <div
      id={inboxId}
      inert={compact && !inboxOpen}
      onKeyDown={closeInbox}
      className={cx(
        "z-50 flex gap-2",
        reserveChat || (contained && !mobile && !overlay)
          ? "absolute max-w-[calc(100%-32px)]"
          : "fixed max-w-[calc(100vw-32px)]",
        compact ? "pointer-events-auto overflow-y-auto overscroll-contain" : "pointer-events-none",
        compact && !inboxOpen && "invisible",
        fromTop || compact ? "flex-col" : "flex-col-reverse",
        position === "top-center"
          ? "w-max items-center"
          : position.endsWith("left")
            ? "items-start"
            : "items-end",
      )}
      style={placement}
    >
      <div ref={connection} className="shrink-0 empty:hidden">
        {children}
      </div>
      {toasts.length > 0 && (
        <section
          ref={section}
          aria-label="Notifications"
          data-position={position}
          className="relative w-fit shrink-0"
          style={{ maxWidth, minWidth: Math.min(widest, maxWidth) }}
          onPointerEnter={() => setHovering(true)}
          onPointerLeave={() => setHovering(false)}
          onFocus={(e) => setFocused(e.target.matches(":focus-visible"))}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
          }}
        >
          <div className={cx("relative w-full", compact ? "flex flex-col gap-2" : "grid")}>
            {/* Covers the fan plus a margin, so the stack does not fold on the way up to a card
            behind it or when the pointer brushes past its edge. */}
            {expanded && !compact && stackHeight > 0 && (
              <span
                className={cx("pointer-events-auto absolute", fromTop ? "top-0" : "bottom-0")}
                style={{
                  left: -TOAST_HOVER_SLOP,
                  right: -TOAST_HOVER_SLOP,
                  height: stackHeight + 2 * TOAST_HOVER_SLOP,
                  translate: `0 ${-away * TOAST_HOVER_SLOP}px`,
                }}
                aria-hidden
              />
            )}
            {toasts.map((toast, index) => (
              <ToastSlot
                key={toast.id}
                id={toast.id}
                onHeight={measure}
                className={cx(
                  "min-w-0",
                  !compact && cx("col-start-1 row-start-1", fromTop ? "self-start" : "self-end"),
                )}
                style={{
                  zIndex: toasts.length - index,
                  transformOrigin: fromTop ? "top" : "bottom",
                  transform: compact
                    ? undefined
                    : expanded
                      ? `translateY(${away * places[index]!.offset}px) scale(1)`
                      : `translateY(${away * places[index]!.rank * (TOAST_PEEK + frontHeight * TOAST_SHRINK)}px) scale(${1 - places[index]!.rank * TOAST_SHRINK})`,
                }}
              >
                <ToastCard
                  toast={toast}
                  fromTop={fromTop}
                  edge={toastEdge(position)}
                  folded={!expanded && places[index]!.rank > 0}
                  expanded={expanded}
                  height={expanded || toast.leaving ? heights[toast.id] : frontHeight || undefined}
                  onDrag={setDragging}
                  onDismiss={dismiss}
                />
              </ToastSlot>
            ))}
          </div>
        </section>
      )}
    </div>
  );
  const notices = reserveChat ? (
    <>
      {compact &&
        inbox &&
        createPortal(
          <button
            ref={inboxButton}
            type="button"
            aria-label="Notification inbox"
            aria-expanded={inboxOpen}
            aria-controls={inboxId}
            onClick={() => setInboxOpen((open) => !open)}
            onKeyDown={closeInbox}
            className="flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-fg-muted hover:bg-fill hover:text-fg"
          >
            <Bell size={16} />
            {toasts.length > 0 && <span className="text-caption tabular">{toasts.length}</span>}
          </button>,
          inbox,
        )}
      <div
        ref={setPlane}
        className={cx(
          "pointer-events-none inset-x-0 top-14 z-50",
          !(compact && inboxOpen) && "overflow-clip",
          overlay ? "fixed" : "absolute",
        )}
        style={{
          top: fromTop || besideComposer ? undefined : "var(--rc-chat-notice-below, 3.5rem)",
          bottom: besideComposer
            ? "max(16px, var(--rc-chat-drawer-bottom, 0px))"
            : fromTop
              ? aboveComposer
              : `var(--rc-chat-notice-foot, ${aboveComposer})`,
        }}
      >
        {cards}
      </div>
    </>
  ) : (
    cards
  );
  return overlay ? createPortal(notices, document.body) : notices;
}

/** One card's place in the stack: measured, and moved by transform only. */
function ToastSlot({
  id,
  onHeight,
  className,
  style,
  children,
}: {
  id: string;
  onHeight: (id: string, height: number) => void;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const body = el.querySelector<HTMLElement>("[data-toast-body]") ?? el;
    const card = el.querySelector<HTMLElement>("[data-toast]");
    const report = () => onHeight(id, body.offsetHeight + (card ? card.offsetHeight - card.clientHeight : 0));
    report();
    return observeSize(body, report);
  }, [id, onHeight]);
  return (
    <div ref={ref} className={cx("rc-toast-slot", className)} style={style}>
      {children}
    </div>
  );
}
