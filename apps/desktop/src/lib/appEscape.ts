const NON_TEXT_INPUT_TYPES = new Set(["button", "checkbox", "image", "radio", "range", "reset", "submit"]);

const EDITABLE_ANCESTOR_SELECTOR =
  'textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"]';

interface EscapeTargetLike {
  closest?(selector: string): EscapeTargetLike | null;
  type?: string;
  isContentEditable?: boolean;
}

/**
 * Whether a focused element inside Settings owns Escape for an active edit or
 * native picker. Non-text inputs such as range sliders, radios and checkboxes
 * do not consume Escape and should still allow closing Settings.
 */
export function blocksSettingsEscape(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as EscapeTargetLike;
  if (el.isContentEditable) return true;
  if (typeof el.closest !== "function") return false;
  const input = el.closest("input");
  if (input) {
    const type = (input.type ?? "text").toLowerCase();
    if (!NON_TEXT_INPUT_TYPES.has(type)) return true;
  }
  return !!el.closest(EDITABLE_ANCESTOR_SELECTOR);
}
