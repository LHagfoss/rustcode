/**
 * Toast queue actions bound to the app store.
 * Split out of `state/store.ts`; pure queue transitions live in `state/toasts.ts`.
 */

import type { AppState } from "./appState";
import { useApp } from "./store";
import { localId } from "./thread";
import {
  clear as clearQueue,
  dismiss as dismissInQueue,
  due as dueInQueue,
  enqueue,
  matchToast,
  pause as pauseToastQueue,
  remove as removeFromQueue,
  resume as resumeToastQueue,
  TOAST_EXIT_MS,
  type Toast,
  type ToastTone,
} from "./toasts";

const get = () => useApp.getState();
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);

/**
 * Shows a toast (ui/Toaster.tsx, state/toasts.ts). Longer notices and actions get
 * more reading time; the pointer or focus on the stack, a drag, or the
 * window in the background stops that clock. Passing an `id` replaces the toast
 * with that id in place (the engine's toast moves from "Starting…" to an error
 * this way); the same text and tone again restarts the shown one instead of
 * stacking a copy. At most three show, newest on top. Returns the toast's id.
 *
 * `detail` is a muted second line: a thread's toast names the thread on the first
 * line and says what became of it on the second, as its system notification does.
 */
export function toast(
  text: string,
  tone: ToastTone = "info",
  options: {
    id?: string;
    detail?: string;
    action?: Toast["action"];
    attention?: boolean;
    threads?: readonly string[];
    persist?: boolean;
    progress?: number;
  } = {},
): string {
  const now = Date.now();
  let id = options.id ?? localId("toast");
  set((s) => {
    const input = { ...options, id, text, tone };
    id = matchToast(s.toasts, input)?.id ?? id;
    const toasts = enqueue(s.toasts, input, { now, paused: s.toastsPaused });
    return { toasts };
  });
  return id;
}

/** Changes a shown toast in place (its progress, the threads it counts), without restarting its timer. */
export function updateToast(
  id: string,
  patch: Partial<Pick<Toast, "text" | "detail" | "progress" | "threads" | "action">>,
) {
  set((s) =>
    s.toasts.some((t) => t.id === id && !t.leaving)
      ? { toasts: s.toasts.map((t) => (t.id === id ? { ...t, ...patch } : t)) }
      : s,
  );
}

/** Drops every toast at once, except the ones that stay until dismissed. */
export function clearToasts() {
  const toasts = clearQueue(get().toasts);
  if (toasts !== get().toasts) set({ toasts });
}

/**
 * Stops the toasts' clocks while the pointer or focus is on the stack, the
 * window is in the background, or one is being dragged, and starts them again
 * with what was left. Idempotent: every pause reason can call it.
 */
export function setToastsPaused(paused: boolean) {
  const now = Date.now();
  set((s) => {
    if (s.toastsPaused === paused) return s;
    return {
      toastsPaused: paused,
      toasts: paused ? pauseToastQueue(s.toasts, now) : resumeToastQueue(s.toasts, now),
    };
  });
}

/** Fades out every toast whose time is up; the Toaster runs this on one timer. */
export function expireToasts() {
  const now = Date.now();
  for (const id of dueInQueue(get().toasts, now)) dismissToast(id);
}

/** Takes a toast away, then drops it once its exit has run (a thrown card's lasts as long as its throw). */
export function dismissToast(id: string, exitMs = TOAST_EXIT_MS) {
  const toasts = dismissInQueue(get().toasts, id);
  if (toasts === get().toasts) return;
  set({ toasts });
  setTimeout(() => {
    const next = removeFromQueue(get().toasts, id);
    if (next !== get().toasts) set({ toasts: next });
  }, exitMs);
}
