/** Anything in the composer card that takes a click of its own; a press elsewhere on the card focuses the field. */
export const COMPOSER_CONTROLS = [
  "[data-permission-review]",
  "button",
  "a[href]",
  "input",
  "textarea",
  "select",
  "label",
  "summary",
  "[contenteditable]:not([contenteditable='false'])",
  "[role=button]",
  "[role=link]",
  "[role=menu]",
  "[role=menuitem]",
  "[role=option]",
  "[role=listbox]",
  "[role=combobox]",
  "[role=switch]",
  "[role=checkbox]",
  "[role=slider]",
  "[role=tab]",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

interface Target {
  closest(selector: string): unknown;
}

/** Whether a press on `target` inside `card` should move focus to the message field. Presses inside
 *  a portal (a menu or popover opened from the card) bubble through React but are not in the card. */
export function pressFocusesField(
  target: Target | null,
  card: { contains(node: unknown): boolean },
): boolean {
  if (!target || !card.contains(target)) return false;
  return !target.closest(COMPOSER_CONTROLS);
}
