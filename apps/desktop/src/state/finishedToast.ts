/**
 * Finished threads share one toast: "Fix the sync test · Finished", then "3 threads finished".
 * A click opens the newest and leaves the rest on the card. Nothing is said for a thread whose
 * row is in view in the sidebar, which already reads Done.
 */

import { NOTIFY_BODY } from "./notify";
import { dismissToast, selectThread, toast, updateToast, useApp } from "./store";
import { threadName } from "./threadNotices";
import type { ToastAction } from "./toasts";

export const FINISHED_TOAST = "finished";

const waiting = (): readonly string[] =>
  useApp.getState().toasts.find((t) => t.id === FINISHED_TOAST && !t.leaving)?.threads ?? [];

function card(threads: readonly string[]): {
  text: string;
  detail: string;
  threads: readonly string[];
  action: ToastAction;
} {
  const newest = threads[0]!;
  return {
    text: threads.length === 1 ? threadName(newest) : `${threads.length} threads finished`,
    detail: threads.length === 1 ? NOTIFY_BODY.finished : threads.map(threadName).join(", "),
    threads,
    action: {
      label: threads.length === 1 ? "Open" : `Open ${threadName(newest)},`,
      openOnClick: true,
      run: () => {
        selectThread(newest);
        show(threads.slice(1));
      },
    },
  };
}

function show(threads: readonly string[]) {
  if (!threads.length) return;
  const { text, ...options } = card(threads);
  toast(text, "success", { id: FINISHED_TOAST, ...options });
}

/** Whether the sidebar shows this thread's row right now: drawn, scrolled into view and uncovered. */
export function rowInView(id: string): boolean {
  if (typeof document === "undefined" || typeof document.elementFromPoint !== "function") return false;
  const row = document.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`);
  if (!row) return false;
  const { left, top, width, height } = row.getBoundingClientRect();
  return width > 0 && row.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}

export function sayFinished(id: string): void {
  if (rowInView(id)) return;
  show([id, ...waiting().filter((other) => other !== id)]);
}

/** The thread was opened, or has something else to say: the card counts it no longer. */
export function forgetFinished(id: string): void {
  const before = waiting();
  if (!before.includes(id)) return;
  const rest = before.filter((other) => other !== id);
  if (rest.length) updateToast(FINISHED_TOAST, card(rest));
  else dismissToast(FINISHED_TOAST);
}
