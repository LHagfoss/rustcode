import { FOCUS_AREA_ATTR, FOCUS_DEFAULT_ATTR, FOCUS_SCOPE_ATTR, restoreChoice } from "./focusAreas";

const RECENT_FOCUS_LIMIT = 8;
let recent: HTMLElement[] = [];
let scope: { root: Element; previous: HTMLElement[] } | undefined;

/**
 * Where focus goes when the control that had it has left the document: that control while it is
 * still there, else the composer's message field, else nothing.
 */
export function returnTarget(previous: HTMLElement | null, composer: HTMLElement | null): HTMLElement | null {
  return restoreChoice<HTMLElement>(previous, (el) => el.isConnected, [composer, null]);
}

function composerField(): HTMLElement | null {
  return (
    document.querySelector<HTMLElement>(`[${FOCUS_AREA_ATTR}="composer"] [${FOCUS_DEFAULT_ATTR}]`) ??
    document.querySelector<HTMLElement>(`[${FOCUS_DEFAULT_ATTR}]`)
  );
}

function shown(el: HTMLElement): boolean {
  return el.isConnected && el.getClientRects().length > 0;
}

/** Keeps the last few controls focus was on, so one that a closing dialog takes away can hand it back. */
export function rememberReturnFocus(event: FocusEvent): void {
  const target = event.target;
  if (!(target instanceof HTMLElement) || target === document.body) return;
  if (recent[recent.length - 1] === target) return;
  if (!scope) {
    const root = target.closest(`[${FOCUS_SCOPE_ATTR}]`);
    if (root) {
      scope = { root, previous: recent };
      recent = [];
    }
  }
  recent.push(target);
  if (recent.length > RECENT_FOCUS_LIMIT) recent.shift();
}

/**
 * Hands the keyboard back to the last control that still exists, or to the composer's field when
 * every one of them went with the view or dialog that took focus. A dialog, a menu or another view
 * unmounts what had focus, and the web view then leaves the keyboard nowhere.
 */
export function focusReturn(): void {
  if (scope && !scope.root.isConnected) {
    recent = scope.previous;
    scope = undefined;
  }
  const active = document.activeElement;
  if (active && active !== document.body) return;
  const previous = [...recent].reverse().find(shown) ?? null;
  const target = returnTarget(previous, composerField());
  if (!target || document.activeElement === target) return;
  recent = [];
  target.focus();
}

/** Watches focus and the document for a control that went away while it had the keyboard. */
export function installFocusReturn(): () => void {
  document.addEventListener("focusin", rememberReturnFocus, true);
  const observer = new MutationObserver(() => {
    const last = recent[recent.length - 1];
    if ((scope && !scope.root.isConnected) || (last && !last.isConnected)) focusReturn();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return () => {
    document.removeEventListener("focusin", rememberReturnFocus, true);
    observer.disconnect();
    scope = undefined;
    recent = [];
  };
}
