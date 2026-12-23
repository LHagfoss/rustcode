const NON_TEXT_INPUT_TYPES = new Set(["button", "checkbox", "image", "radio", "range", "reset", "submit"]);

const EDITABLE_ANCESTOR_SELECTOR =
  'textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"]';

export interface EscapeTargetLike {
  closest?(selector: string): EscapeTargetLike | null;
  type?: string;
  isContentEditable?: boolean;
}

export interface EscapeKeyEventLike {
  key: string;
  defaultPrevented: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  target: EventTarget | EscapeTargetLike | null;
}

export interface AppEscapeState {
  settings: string | null;
  view: { kind: string };
  onboardingOpen: boolean;
  switcherOpen: boolean;
  grant: unknown;
  confirm: unknown;
}

export type AppEscapeAction = "close-settings" | "back-to-chat" | null;

function asTargetLike(target: EventTarget | EscapeTargetLike | null): EscapeTargetLike | null {
  if (!target || typeof target !== "object") return null;
  return target as EscapeTargetLike;
}

/**
 * Whether Escape should stay with the focused control because an active text
 * edit or native picker owns it. Non-text inputs such as range sliders,
 * checkboxes and radios do not consume Escape for editing.
 */
export function isEditableEscapeTarget(target: EventTarget | EscapeTargetLike | null): boolean {
  const el = asTargetLike(target);
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (typeof el.closest !== "function") return false;
  const input = el.closest("input");
  if (input) {
    const type = (input.type ?? "text").toLowerCase();
    if (!NON_TEXT_INPUT_TYPES.has(type)) return true;
  }
  return !!el.closest(EDITABLE_ANCESTOR_SELECTOR);
}

/**
 * Decides whether a top-level Escape keydown should close Settings or return
 * to the chat view, preserving nested menus, dialogs, shortcut capture and
 * active text edits.
 */
export function appEscapeAction(event: EscapeKeyEventLike, state: AppEscapeState): AppEscapeAction {
  if (event.key !== "Escape" || event.defaultPrevented) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (state.switcherOpen || state.grant || state.confirm) return null;
  if (isEditableEscapeTarget(event.target)) return null;
  if (state.settings) {
    return state.onboardingOpen ? null : "close-settings";
  }
  return state.view.kind !== "chat" ? "back-to-chat" : null;
}
