import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  dragOpacity,
  edgeTranslate,
  follow,
  holdSelection,
  isClick,
  leaves,
  type PullSample,
  releaseSpeed,
  startsDrag,
  type ToastEdge,
  throwMs,
  towardsEdge,
  unfollow,
} from "../lib/toastDrag";
import { dismissToast, type Toast } from "../state/store";
import { X } from "./icons";
import { cx, Pill } from "./primitives";
import { Ring } from "./threadInfo/parts";

/** How long a card takes back to its place when it is let go short of leaving. */
const RETURN_MS = 280;
/** A two-finger swipe has no release: this long without a wheel event ends it. */
const SWIPE_IDLE_MS = 140;
/** The throw ends this far past the window edge, clear of the card's shadow. */
const EDGE_CLEARANCE = 32;

interface DragSession {
  pointerId: number;
  x: number;
  y: number;
  /** The pull the card already had when pressed (mid spring-back). */
  start: number;
  samples: PullSample[];
  moved: boolean;
  /** Puts the document back; safe to call twice. */
  release: () => void;
}

/** The momentum of a swipe that threw one card must not carry the next one away with it. */
let momentumUntil = 0;

/** No native drag and no text selection, even where the platform starts one despite `user-select: none`. */
function preventNativeDrag(e: React.PointerEvent) {
  e.preventDefault();
  window.getSelection()?.removeAllRanges();
}

/** Moves one card with a drag or a two-finger swipe, and throws it off its edge or springs it back. */
function useThrow(toast: Toast, edge: ToastEdge, onDrag: (dragging: boolean) => void, onClick: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<DragSession | null>(null);
  const out = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [thrown, setThrown] = useState(false);

  const size = useCallback(
    () => (edge === "top" ? ref.current?.offsetHeight : ref.current?.offsetWidth) ?? 0,
    [edge],
  );

  const place = useCallback(
    (pull: number) => {
      const el = ref.current;
      if (!el) return;
      out.current = follow(pull);
      el.style.transition = "none";
      el.style.translate = edgeTranslate(edge, out.current);
      el.style.opacity = String(dragOpacity(pull, size()));
    },
    [edge, size],
  );

  const settle = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    out.current = 0;
    el.style.transition = `translate ${RETURN_MS}ms var(--ease-spring), opacity ${RETURN_MS}ms var(--ease-spring), height 220ms var(--ease-snappy)`;
    el.style.translate = "";
    el.style.opacity = "";
  }, []);

  const throwOut = useCallback(
    (speed: number) => {
      const el = ref.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const distance =
        (edge === "right" ? window.innerWidth - rect.left : edge === "left" ? rect.right : rect.bottom) +
        EDGE_CLEARANCE;
      const ms = throwMs(distance, speed);
      el.style.transition = `translate ${ms}ms var(--ease-snappy), opacity ${ms}ms ease-in`;
      el.style.translate = edgeTranslate(edge, out.current + distance);
      el.style.opacity = "0";
      setThrown(true);
      dismissToast(toast.id, ms);
    },
    [edge, toast.id],
  );

  const returned = thrown && !toast.leaving;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!returned || !el) return;
    out.current = 0;
    Object.assign(el.style, { transition: "", translate: "", opacity: "" });
    setThrown(false);
  }, [returned]);

  const end = useCallback(
    (speed: number | null) => {
      const session = drag.current;
      if (!session) return;
      drag.current = null;
      session.release();
      setDragging(false);
      onDrag(false);
      const el = ref.current;
      if (el?.hasPointerCapture(session.pointerId)) el.releasePointerCapture(session.pointerId);
      if (speed === null) settle();
      else throwOut(speed);
    },
    [onDrag, settle, throwOut],
  );
  useEffect(() => () => end(null), [end]);

  useEffect(() => {
    if (!dragging) return;
    const blur = () => end(null);
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, [dragging, end]);

  useEffect(() => {
    const el = ref.current;
    if (!el || toast.leaving || edge === "top") return;
    let pull = 0;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const onWheel = (e: WheelEvent) => {
      if (drag.current || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      e.preventDefault();
      if (e.timeStamp < momentumUntil) {
        momentumUntil = e.timeStamp + SWIPE_IDLE_MS;
        return;
      }
      pull += towardsEdge(edge, -e.deltaX, 0);
      place(pull);
      clearTimeout(idle);
      if (leaves(pull, 0, size())) {
        momentumUntil = e.timeStamp + SWIPE_IDLE_MS;
        throwOut(0);
        return;
      }
      idle = setTimeout(() => {
        pull = 0;
        settle();
      }, SWIPE_IDLE_MS);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      clearTimeout(idle);
      el.removeEventListener("wheel", onWheel);
    };
  }, [edge, place, settle, size, throwOut, toast.leaving]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || drag.current || toast.leaving || !startsDrag(e.target as HTMLElement)) return;
    preventNativeDrag(e);
    const el = e.currentTarget;
    const [x = 0, y = 0] = getComputedStyle(el)
      .translate.split(" ")
      .map((part) => Number.parseFloat(part) || 0);
    const start = unfollow(towardsEdge(edge, x, y));
    place(start);
    el.setPointerCapture(e.pointerId);
    drag.current = {
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      start,
      samples: [{ at: e.timeStamp, pull: start }],
      moved: false,
      release: holdSelection(document),
    };
    setDragging(true);
    onDrag(true);
  };

  const pullAt = (session: DragSession, e: React.PointerEvent) =>
    session.start + towardsEdge(edge, e.clientX - session.x, e.clientY - session.y);

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const session = drag.current;
    if (!session || session.pointerId !== e.pointerId) return;
    const pull = pullAt(session, e);
    session.moved ||= !isClick(e.clientX - session.x, e.clientY - session.y);
    session.samples = [...session.samples.slice(-7), { at: e.timeStamp, pull }];
    place(pull);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const session = drag.current;
    if (!session || session.pointerId !== e.pointerId) return;
    if (!session.moved) {
      end(null);
      onClick();
      return;
    }
    const speed = releaseSpeed(session.samples, e.timeStamp);
    end(leaves(pullAt(session, e), speed, size()) ? speed : null);
  };

  const onPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId === e.pointerId) end(null);
  };

  return {
    ref,
    dragging,
    thrown,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture: () => end(null),
    },
  };
}

function Mark({ toast }: { toast: Toast }) {
  const tone = toast.tone === "error" ? "error" : toast.attention ? "needs" : null;
  if (!tone && toast.progress === undefined) return null;
  return (
    <span className="flex h-7 shrink-0 items-center self-start" data-toast-mark={tone ?? "progress"}>
      {tone ? (
        <span
          className={cx(
            "rc-toast-dot rc-dot-in mx-0.5 size-1.5 rounded-full bg-current",
            tone === "error" ? "text-danger" : "text-status-needs",
          )}
        />
      ) : (
        <Ring fraction={Math.min(1, Math.max(0.04, toast.progress ?? 0))} diameter={14} stroke={2} />
      )}
    </span>
  );
}

export function ToastCard({
  toast,
  height,
  folded,
  expanded,
  fromTop,
  edge,
  onDrag,
  onDismiss,
}: {
  toast: Toast;
  /** Its drawn height, so a change animates: its own, or the front card's while folded. */
  height?: number;
  /** A card behind the front one at rest: its text is hidden. */
  folded: boolean;
  /** The stack is open: a long message shows all of itself. */
  expanded: boolean;
  /** Anchored at the top: it drops in from above. */
  fromTop: boolean;
  edge: ToastEdge;
  onDrag: (dragging: boolean) => void;
  /** Dismisses it, and hands the keyboard on when the keyboard asked. */
  onDismiss: (id: string, keyboard: boolean) => void;
}) {
  const { action } = toast;
  const opens = !!action?.openOnClick;
  const act = () => {
    dismissToast(toast.id);
    action?.run();
  };
  const click = () => {
    if (opens) act();
    else if (!action) dismissToast(toast.id);
  };
  const { ref, dragging, thrown, handlers } = useThrow(toast, edge, onDrag, click);
  const tabIndex = folded ? -1 : undefined;
  const motion = !toast.leaving ? `rc-toast-in${fromTop ? "-top" : ""}` : thrown ? "" : "rc-toast-out";
  return (
    <div
      ref={ref}
      role={toast.tone === "error" ? "alert" : "status"}
      data-toast={toast.id}
      data-toast-tone={toast.tone}
      {...handlers}
      style={{ height }}
      className={cx(
        "rc-toast pointer-events-auto relative w-full touch-none text-callout select-none",
        dragging ? "cursor-grabbing" : opens || !action ? "cursor-pointer" : "cursor-default",
        motion,
      )}
    >
      {opens && (
        <button
          type="button"
          aria-label={`${action.label} ${toast.text}`}
          tabIndex={tabIndex}
          className="pointer-events-none absolute inset-0 rounded-xl -outline-offset-2"
          onClick={act}
        />
      )}
      <div
        data-toast-body
        aria-hidden={folded || undefined}
        className={cx(
          "flex gap-2 p-1 pl-4 transition-opacity duration-150 ease-out",
          toast.detail ? "items-center" : "items-start",
          folded && "opacity-0",
        )}
      >
        <Mark toast={toast} />
        <div className="min-w-0 flex-1 py-1.5">
          <p
            className={cx("text-fg", toast.detail ? "truncate" : "line-clamp-3", "wrap-anywhere")}
            style={toast.detail ? undefined : { WebkitLineClamp: expanded ? 12 : 4 }}
          >
            {toast.text}
          </p>
          {toast.detail && <p className="mt-px truncate text-sub text-fg-muted">{toast.detail}</p>}
        </div>
        {action && !opens && (
          <Pill tabIndex={tabIndex} onClick={act}>
            {action.label}
          </Pill>
        )}
        <button
          type="button"
          data-toast-dismiss
          aria-label={`Dismiss ${toast.text}`}
          tabIndex={tabIndex}
          onClick={(e) => onDismiss(toast.id, e.detail === 0)}
          className={cx("rc-icon-button relative flex size-7 shrink-0", action && !opens && "-ml-1")}
        >
          <span className="absolute -inset-1" aria-hidden />
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
