import {
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { KEYBOARD_NAV } from "./focusModality";

/** How long the pointer rests on a target before its tip appears. */
export const HOVER_OPEN_MS = 300;

/** A hover card covers more than a tip, so it waits for a pointer that stays. */
export const HOVER_CARD_OPEN_MS = 500;

/** How long a tip outlives the pointer leaving its target: a slip off and back changes nothing. */
export const HOVER_CLOSE_MS = 80;

/** Slightly longer grace for hover cards so crossing the gap onto an interactive card does not drop it. */
export const HOVER_CARD_CLOSE_MS = 140;

/** A target entered this soon after a tip closed takes the closed tip's place at once. */
export const HOVER_SWITCH_MS = 400;

/** A tip's identity: one per mounted tooltip or hover card. */
export type TipId = symbol;

export interface HoverTiming {
  /** Milliseconds since load, monotonic. */
  now: () => number;
  /** Runs `run` after `ms`; the handle it returns goes to `cancel`. */
  after: (ms: number, run: () => void) => unknown;
  cancel: (handle: unknown) => void;
}

export interface HoverTipsOptions extends Partial<HoverTiming> {
  /** Rest before this track opens; defaults to `HOVER_OPEN_MS`. */
  openMs?: number;
  /** Close delay for this track; defaults to `HOVER_CLOSE_MS`. */
  closeMs?: number;
  /** Called whenever the track enters or leaves an active (open or waiting) state. */
  onActivity?: () => void;
}

/**
 * The tips' one open/close timing. Per-tip subscriptions keep hover notifications O(1) even when
 * hundreds of tooltips are mounted on screen, and a single shared activity hook drives global
 * dismissal listeners (scroll, Escape, resize, window blur) without per-tip effect churn.
 */
export class HoverTips {
  #timing: HoverTiming;
  #openMs: number;
  #closeMs: number;
  #onActivity?: () => void;
  #open: TipId | undefined;
  #waiting: TipId | undefined;
  #handedOver = false;
  #closedAt: number | undefined;
  #openTimer: unknown;
  #closeTimer: unknown;
  #triggers = new Map<TipId, Element>();
  #enterOrigins = new Map<TipId, { top: number; left: number }>();
  #listeners = new Set<() => void>();
  #tipListeners = new Map<TipId, Set<() => void>>();

  constructor(options: HoverTipsOptions = {}) {
    this.#timing = {
      now: options.now ?? (() => performance.now()),
      after: options.after ?? ((ms, run) => setTimeout(run, ms)),
      cancel: options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)),
    };
    this.#openMs = options.openMs ?? HOVER_OPEN_MS;
    this.#closeMs = options.closeMs ?? HOVER_CLOSE_MS;
    this.#onActivity = options.onActivity;
  }

  /** Subscribes to every transition on this track. */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Subscribes only to transitions that change `id`'s open state. */
  subscribeTip(id: TipId, listener: () => void): () => void {
    let set = this.#tipListeners.get(id);
    if (!set) {
      set = new Set();
      this.#tipListeners.set(id, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#tipListeners.delete(id);
    };
  }

  /** Whether this tip is the one on screen. */
  isOpen(id: TipId): boolean {
    return this.#open === id;
  }

  /** Whether this tip is on screen in the place of a neighbour, so it should not animate in again. */
  tookOver(id: TipId): boolean {
    return this.#open === id && this.#handedOver;
  }

  /** Whether this tip is on screen or still waiting to be. */
  isArmed(id: TipId): boolean {
    return this.#open === id || this.#waiting === id;
  }

  /** Whether any tip on this track is open or waiting. */
  hasActive(): boolean {
    return this.#open !== undefined || this.#waiting !== undefined;
  }

  /** The pointer or the keyboard arrived on a target. */
  enter(id: TipId, trigger?: Element | null): void {
    if (trigger) {
      this.#triggers.set(id, trigger);
      if (typeof trigger.getBoundingClientRect === "function") {
        const rect = trigger.getBoundingClientRect();
        this.#enterOrigins.set(id, { top: rect.top, left: rect.left });
      }
    }
    if (this.#open === id) {
      this.#cancelClose();
      return;
    }
    this.#cancelOpen();
    const handOver = this.#open !== undefined || this.#justClosed();
    if (handOver) {
      this.#show(id, true);
      return;
    }
    this.#waiting = id;
    this.#openTimer = this.#timing.after(this.#openMs, () => {
      this.#openTimer = undefined;
      if (this.#waiting !== id) return;
      this.#show(id);
    });
    this.#onActivity?.();
  }

  /** The pointer or the keyboard left a target: its tip has the close delay, then goes. */
  leave(id: TipId): void {
    if (this.#waiting === id) {
      this.#cancelOpen();
      this.#onActivity?.();
    }
    if (this.#open !== id) return;
    this.#cancelClose();
    this.#closeTimer = this.#timing.after(this.#closeMs, () => {
      this.#closeTimer = undefined;
      this.#hide();
    });
  }

  /** A press, Escape or a scroll: the tip goes now and does not come back on its own. */
  dismiss(id: TipId): void {
    let changedActivity = false;
    if (this.#waiting === id) {
      this.#cancelOpen();
      changedActivity = true;
    }
    if (this.#open === id) {
      this.#hide();
      return;
    }
    if (changedActivity) this.#onActivity?.();
  }

  /** Dismisses any active or waiting tip whose trigger is inside `scrolled`. */
  dismissOnScroll(scrolled: EventTarget | null): void {
    const waiting = this.#waiting;
    if (waiting !== undefined) {
      const target = this.#triggers.get(waiting) ?? null;
      if (scrollMovesTarget(scrolled, target) && this.#movedSinceEnter(waiting, target)) {
        this.dismiss(waiting);
      }
    }
    const open = this.#open;
    if (open !== undefined && scrollMovesTarget(scrolled, this.#triggers.get(open) ?? null)) {
      this.dismiss(open);
    }
  }

  /** Something opened over every target (the command palette): no tip stays or appears behind it. */
  dismissAll(): void {
    const hadWaiting = this.#waiting !== undefined;
    this.#hide();
    if (hadWaiting) this.#onActivity?.();
  }

  /** The target is gone (it unmounted, or its row was dragged away): nothing waits for it. */
  forget(id: TipId): void {
    this.#triggers.delete(id);
    this.#enterOrigins.delete(id);
    this.dismiss(id);
  }

  #movedSinceEnter(id: TipId, target: Element | null): boolean {
    const origin = this.#enterOrigins.get(id);
    if (!origin || !target || typeof target.getBoundingClientRect !== "function") return true;
    const rect = target.getBoundingClientRect();
    return Math.abs(rect.top - origin.top) >= 1 || Math.abs(rect.left - origin.left) >= 1;
  }

  #show(id: TipId, handedOver = false): void {
    this.#handedOver = handedOver;
    const previous = this.#open;
    this.#cancelOpen();
    this.#cancelClose();
    this.#waiting = undefined;
    this.#open = id;
    this.#notify(previous !== undefined && previous !== id ? [previous, id] : [id]);
    this.#onActivity?.();
  }

  #hide(): void {
    this.#cancelOpen();
    this.#cancelClose();
    this.#waiting = undefined;
    if (this.#open === undefined) return;
    const previous = this.#open;
    this.#open = undefined;
    this.#closedAt = this.#timing.now();
    this.#notify([previous]);
    this.#onActivity?.();
  }

  #justClosed(): boolean {
    return this.#closedAt !== undefined && this.#timing.now() - this.#closedAt <= HOVER_SWITCH_MS;
  }

  #cancelOpen(): void {
    if (this.#openTimer === undefined) return;
    this.#timing.cancel(this.#openTimer);
    this.#openTimer = undefined;
    this.#waiting = undefined;
  }

  #cancelClose(): void {
    if (this.#closeTimer === undefined) return;
    this.#timing.cancel(this.#closeTimer);
    this.#closeTimer = undefined;
  }

  #notify(ids: readonly TipId[]): void {
    for (const listener of this.#listeners) listener();
    for (const id of ids) {
      const set = this.#tipListeners.get(id);
      if (!set) continue;
      for (const listener of set) listener();
    }
  }
}

/**
 * The two families of tip that share the timing. A tooltip and a hover card never close each
 * other: a tip inside an open hover card never takes the card out from under the pointer.
 */
export type TipTrack = "tooltip" | "card";

let globalDismissAttached = false;

function handleGlobalScroll(event: Event): void {
  for (const tips of Object.values(TRACKS)) tips.dismissOnScroll(event.target);
}

function handleGlobalKeyDown(event: Event): void {
  if ((event as KeyboardEvent).key === "Escape") dismissAllTips();
}

function syncGlobalListeners(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const active = TRACKS.tooltip.hasActive() || TRACKS.card.hasActive();
  if (active === globalDismissAttached) return;
  globalDismissAttached = active;
  const method = active ? "addEventListener" : "removeEventListener";
  document[method]("scroll", handleGlobalScroll, true);
  document[method]("keydown", handleGlobalKeyDown, true);
  window[method]("resize", dismissAllTips);
  window[method]("blur", dismissAllTips);
}

const TRACKS: Record<TipTrack, HoverTips> = {
  tooltip: new HoverTips({ closeMs: HOVER_CLOSE_MS, onActivity: syncGlobalListeners }),
  card: new HoverTips({
    openMs: HOVER_CARD_OPEN_MS,
    closeMs: HOVER_CARD_CLOSE_MS,
    onActivity: syncGlobalListeners,
  }),
};

/** Puts out every tooltip and hover card, open or still waiting, for a surface that opens over them all. */
export function dismissAllTips(): void {
  for (const tips of Object.values(TRACKS)) tips.dismissAll();
}

/** The tips of one track: a tooltip waits behind a tooltip, a hover card behind a hover card. */
export function tipTrack(track: TipTrack): HoverTips {
  return TRACKS[track];
}

function keyboardFocus(): boolean {
  return typeof document !== "undefined" && document.documentElement.hasAttribute(KEYBOARD_NAV);
}

/**
 * Whether a scroll moved the tip's target: one in a scroller that holds the target, or the page
 * itself. A transcript that follows a streaming reply, or a list inside the card, scrolls on its
 * own and must not put out a tip hanging off something it does not hold.
 */
export function scrollMovesTarget(scrolled: EventTarget | null, target: object | null): boolean {
  const scroller = scrolled as Partial<Pick<Node, "contains">> | null;
  if (!target || typeof scroller?.contains !== "function") return true;
  return scroller.contains(target as Node);
}

export interface HoverTip {
  /** Whether this tip is the one on screen. */
  open: boolean;
  /** It is on screen in the place of a neighbour's tip. */
  tookOver: boolean;
  /** The DOM element that triggered this tip, populated on enter or keyboard focus. */
  triggerRef: RefObject<HTMLElement | null>;
  /** Puts this tip out now, and cancels it if it was still waiting. */
  dismiss: () => void;
  /** On the element the tip hangs off: a tooltip's trigger, a hover card's row. */
  triggerProps: {
    onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerLeave: () => void;
    onPointerDown: () => void;
    onPointerUp: () => void;
    onClick: () => void;
    onFocus: (event: ReactFocusEvent<HTMLElement>) => void;
    onBlur: () => void;
  };
  /** On a card that takes the pointer (one with controls in it): the tip holds while the pointer crosses. */
  contentProps: { onPointerEnter: () => void; onPointerLeave: () => void };
}

/** The one timing a tooltip and a hover card share (lib/hover.ts). */
export function useHoverTip(track: TipTrack = "tooltip"): HoverTip {
  const tips = tipTrack(track);
  const [id] = useState<TipId>(() => Symbol(track));
  const subscribe = useCallback((listener: () => void) => tips.subscribeTip(id, listener), [tips, id]);
  const open = useSyncExternalStore(
    subscribe,
    () => tips.isOpen(id),
    () => false,
  );
  const pressed = useRef(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  const dismiss = useCallback(() => tips.dismiss(id), [tips, id]);

  useEffect(() => () => tips.forget(id), [tips, id]);

  const triggerProps = useMemo(
    () => ({
      onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => {
        if (event.pointerType === "touch") return;
        triggerRef.current = event.currentTarget;
        pressed.current = false;
        tips.enter(id, event.currentTarget);
      },
      onPointerLeave: () => {
        pressed.current = false;
        tips.leave(id);
      },
      onPointerDown: () => {
        pressed.current = true;
        tips.dismiss(id);
      },
      onPointerUp: () => {
        pressed.current = false;
      },
      onClick: () => {
        tips.dismiss(id);
      },
      onFocus: (event: ReactFocusEvent<HTMLElement>) => {
        if (pressed.current || !keyboardFocus()) return;
        triggerRef.current = event.currentTarget;
        tips.enter(id, event.currentTarget);
      },
      onBlur: () => {
        pressed.current = false;
        tips.leave(id);
      },
    }),
    [tips, id],
  );

  const contentProps = useMemo(
    () => ({
      onPointerEnter: () => tips.enter(id),
      onPointerLeave: () => tips.leave(id),
    }),
    [tips, id],
  );

  return { open, tookOver: open && tips.tookOver(id), triggerRef, dismiss, triggerProps, contentProps };
}
