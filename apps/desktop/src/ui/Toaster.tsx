// Up to three toasts, newest in front (state/toasts.ts keeps the queue), on the composer's surface in
// the position Settings › Appearance › Toast position picks (top center by default). A dot says the
// tone. At rest the cards behind the front one take its height and
// hide their text, so only their edges peek past it. Info and success leave after 2.5 s, errors
// after 5 s. The pointer or focus on the stack, a drag, or the window in the background stops the
// clock. A click opens a linked thread. Escape or an elastic left pull past 48px (or a flick) dismisses; at 160px the
// pull tears the card off before the release. A drag never selects text anywhere.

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
import { isImeEvent } from "../lib/ime";
import { observeSize } from "../lib/resize";
import {
  dragOpacity,
  dragState,
  holdSelection,
  isClick,
  startsDrag,
  TOAST_DRAG_MS,
  unstretch,
} from "../lib/toastDrag";
import { dismissToast, expireToasts, setToastsPaused, type Toast, useApp } from "../state/store";
import { toastFromTop, toastPlacement, useToastPosition } from "../state/toastPosition";
import { nextExpiry, TOAST_EXIT_MS } from "../state/toasts";
import { PANEL_SHEET_AT } from "../state/viewActions";
import { Check, CircleAlert, Info } from "./icons";
import { Bell } from "./iconsExtra";
import { cx, Pill, Spinner } from "./primitives";

/** How far the cards behind the front one peek past its edge, and how much smaller each is. */
const TOAST_PEEK = 6;
const TOAST_SHRINK = 0.04;
/** The hover area reaches this far past the stack, so brushing its edge does not fold it. */
const TOAST_HOVER_SLOP = 12;
/** The 8px between fanned-out cards. */
const TOAST_GAP = 8;
/** A quiet settle on the check after a spinner finishes. */
const TOAST_SETTLE_MS = 320;

/** A popover, menu or dialog over the toast takes Escape and the click first. */
function aboveToasts(): boolean {
  return !!document.querySelector(
    '[data-radix-popper-content-wrapper]:not(:has([role="tooltip"])), [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
  );
}

interface DragSession {
  pointerId: number;
  x: number;
  y: number;
  /** When the press began, for a flick. */
  at: number;
  /** The pull the card already had when pressed (mid spring-back), in pointer px. */
  pull: number;
  moved: boolean;
  /** Puts the document back; safe to call twice. */
  release: () => void;
}

function ToastCard({
  toast,
  height,
  compact,
  fromTop,
  onDrag,
}: {
  toast: Toast;
  /** Its drawn height, so a change animates: its own, or the front card's while compact. */
  height?: number;
  /** A card behind the front one at rest: its text is hidden. */
  compact: boolean;
  /** Anchored at the top: it drops in from above. */
  fromTop: boolean;
  onDrag: (dragging: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<DragSession | null>(null);
  const [dragging, setDragging] = useState(false);
  const [flung, setFlung] = useState(false);

  // Whatever ends the drag, the document gets its selection back: pointerup,
  // pointercancel, a lost capture, the window blurring, or this card leaving.
  const end = useCallback(
    (flyOut: boolean) => {
      const session = drag.current;
      const el = ref.current;
      drag.current = null;
      session?.release();
      setDragging(false);
      onDrag(false);
      if (session && el?.hasPointerCapture(session.pointerId)) {
        el.releasePointerCapture(session.pointerId);
      }
      if (flyOut && session && el) {
        el.style.transition = `translate ${TOAST_EXIT_MS}ms var(--ease-snappy), opacity ${TOAST_EXIT_MS}ms var(--ease-snappy)`;
        el.style.translate = `${(Number.parseFloat(el.style.translate) || 0) - 64}px`;
        el.style.opacity = "0";
        setFlung(true);
        dismissToast(toast.id);
        return;
      }
      if (el) {
        el.style.transition = `translate ${TOAST_DRAG_MS}ms var(--ease-snappy), opacity ${TOAST_DRAG_MS}ms var(--ease-snappy), height 220ms var(--ease-snappy)`;
        el.style.translate = "";
        el.style.opacity = "";
      }
    },
    [onDrag, toast.id],
  );
  useEffect(() => () => end(false), [end]);

  useEffect(() => {
    if (!dragging) return;
    const blur = () => end(false);
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, [dragging, end]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || drag.current || toast.leaving || !startsDrag(e.target as HTMLElement)) return;
    // No native drag and no text selection, even where the platform would
    // start one despite the document's `user-select: none`.
    e.preventDefault();
    window.getSelection()?.removeAllRanges();
    const el = e.currentTarget;
    const style = getComputedStyle(el);
    const offset = Number.parseFloat(style.translate) || 0;
    const opacity = style.opacity;
    el.style.transition = "none";
    el.style.translate = `${offset}px`;
    el.style.opacity = opacity;
    el.setPointerCapture(e.pointerId);
    drag.current = {
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      at: e.timeStamp,
      pull: unstretch(offset),
      moved: false,
      release: holdSelection(document),
    };
    setDragging(true);
    onDrag(true);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const session = drag.current;
    const el = ref.current;
    if (!session || !el || session.pointerId !== e.pointerId) return;
    const dx = e.clientX - session.x;
    session.moved ||= !isClick(dx, e.clientY - session.y);
    const state = dragState(dx + session.pull);
    if (state.tornOff) {
      end(true);
      return;
    }
    el.style.translate = `${state.dx}px`;
    el.style.opacity = String(dragOpacity(state.away));
  };

  const activateCard = () => {
    if (toast.action?.openOnClick) toast.action.run();
    dismissToast(toast.id);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const session = drag.current;
    if (!session || session.pointerId !== e.pointerId) return;
    const dx = e.clientX - session.x;
    const dy = e.clientY - session.y;
    if (!session.moved && isClick(dx, dy)) {
      end(false);
      activateCard();
      return;
    }
    end(dragState(dx + session.pull, e.timeStamp - session.at).dismiss);
  };

  const onPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId === e.pointerId) end(false);
  };
  const onLostPointerCapture = () => {
    if (drag.current) end(false);
  };

  const error = toast.tone === "error";
  // A promise-style toast (the engine's start) is replaced in place by its success; the spinner
  // it had settles into the green dot instead of swapping between two unrelated marks.
  const spinning = toast.progress !== undefined && !error;
  const wasSpinning = useRef(spinning);
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const before = wasSpinning.current;
    wasSpinning.current = spinning;
    if (!before || spinning || toast.tone !== "success") return;
    setSettled(true);
    const timer = setTimeout(() => setSettled(false), TOAST_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [spinning, toast.tone]);
  const edge = fromTop ? "-top" : "";
  const motion = toast.leaving ? (flung ? "" : `rc-toast-out${edge}`) : `rc-toast-in${edge}`;
  return (
    <div
      ref={ref}
      role={error ? "alert" : "status"}
      data-toast={toast.id}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onLostPointerCapture}
      style={{ height }}
      className={cx(
        "rc-toast rc-toast-card pointer-events-auto relative w-full cursor-pointer touch-none text-callout select-none active:cursor-grabbing",
        motion,
      )}
    >
      <div
        data-toast-body
        aria-hidden={compact || undefined}
        className={cx(
          "flex items-center gap-3 py-3 pl-4 transition-opacity duration-150 ease-out",
          toast.action && !toast.action.openOnClick ? "pr-2" : "pr-4",
          compact && "opacity-0",
        )}
      >
        {toast.action?.openOnClick && (
          <button
            type="button"
            aria-label={`${toast.action.label} ${toast.text}`}
            tabIndex={compact ? -1 : undefined}
            className="pointer-events-none absolute inset-0 rounded-xl focus-visible:ring-inset"
            onClick={activateCard}
          />
        )}
        <div className="flex min-w-0 flex-1 items-start gap-2 leading-snug">
          <span
            className={cx(
              "rc-dot-in flex h-[1lh] w-4 shrink-0 items-center justify-center transition-transform duration-150",
              spinning
                ? "text-fg-muted"
                : error
                  ? "text-danger"
                  : toast.tone === "success"
                    ? "text-success"
                    : "text-accent",
            )}
            data-toast-tone={toast.tone}
          >
            {spinning ? (
              <Spinner size={14} />
            ) : error ? (
              <CircleAlert size={16} />
            ) : toast.tone === "success" ? (
              <Check size={16} className={cx(settled && "rc-dot-in")} />
            ) : (
              <Info size={16} />
            )}
          </span>
          {toast.detail ? (
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-fg leading-snug">{toast.text}</p>
              <p className="truncate text-sub text-fg-muted leading-snug">{toast.detail}</p>
            </div>
          ) : (
            <p className="line-clamp-3 min-w-0 flex-1 font-medium text-fg leading-snug">{toast.text}</p>
          )}
        </div>
        {toast.action && !toast.action.openOnClick && <ToastActionButton toast={toast} compact={compact} />}
      </div>
      {toast.persist && toast.progress !== undefined && (
        <span className="absolute inset-x-0 bottom-0 h-0.5 bg-fill" aria-hidden>
          <span
            className="block h-full bg-accent transition-[width] duration-300 ease-snappy"
            style={{ width: `${Math.round(Math.min(1, Math.max(0, toast.progress)) * 100)}%` }}
          />
        </span>
      )}
    </div>
  );
}

function ToastActionButton({ toast, compact }: { toast: Toast; compact: boolean }) {
  const action = toast.action;
  if (!action) return null;
  return (
    <Pill
      prominent
      tabIndex={compact ? -1 : undefined}
      onClick={() => {
        action.run();
        dismissToast(toast.id);
      }}
    >
      {action.label}
    </Pill>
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
          position === "bottom-left" ? notice.right + 16 <= lane.left : notice.left >= lane.right + 16,
        );
      } else {
        setBesideComposer(false);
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
  // The stack holds only the front card in flow; the cards behind it are absolute and need the
  // front card's height, and their own, to fan out below it without overlapping.
  const [heights, setHeights] = useState<Record<string, number>>({});
  const measure = useCallback((id: string, height: number) => {
    setHeights((prev) => (prev[id] === height ? prev : { ...prev, [id]: height }));
  }, []);

  let stack = 0;
  const offsets = toasts.map((toast) => {
    const at = stack;
    stack += (heights[toast.id] ?? 0) + TOAST_GAP;
    return at;
  });
  const stackHeight = toasts.length ? stack - TOAST_GAP : 0;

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
      dismissToast(front.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [coveredToastIds]);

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
        position === "top-center" ? "items-center" : position.endsWith("left") ? "items-start" : "items-end",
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
          className="relative w-fit min-w-48 max-w-96 shrink-0"
          onPointerEnter={() => setHovering(true)}
          onPointerLeave={() => setHovering(false)}
          onFocus={() => setFocused(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
          }}
        >
          <div className={cx("relative w-full", compact && "flex flex-col gap-2")}>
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
                  compact || index === 0
                    ? "relative"
                    : cx("absolute inset-x-0", fromTop ? "top-0" : "bottom-0"),
                  fromTop ? "origin-top" : "origin-bottom",
                )}
                style={{
                  zIndex: toasts.length - index,
                  transform: compact
                    ? undefined
                    : expanded
                      ? `translateY(${away * (offsets[index] ?? 0)}px) scale(1)`
                      : `translateY(${away * index * TOAST_PEEK}px) scale(${Math.max(0.9, 1 - index * TOAST_SHRINK)})`,
                }}
              >
                <ToastCard
                  toast={toast}
                  fromTop={fromTop}
                  compact={!expanded && index > 0}
                  height={heights[(expanded ? toast.id : toasts[0]?.id) ?? ""]}
                  onDrag={setDragging}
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
