import { KEYBOARD_NAV } from "../lib/focusModality";
import { nextRow, type OrderSection } from "../state/sidebarRows";

export function projectHandle(root: ParentNode, key: string) {
  return root.querySelector<HTMLElement>(`[data-project-id="${CSS.escape(key)}"] [data-project-handle]`);
}

export function moveInList(
  e: React.KeyboardEvent,
  delta: -1 | 1 | "Home" | "End",
  order: OrderSection[],
  focusRow: (id: string) => boolean,
) {
  const from = e.target as HTMLElement;
  const entries: (string | HTMLElement)[] = [];
  for (const section of order) {
    const root = e.currentTarget.querySelector(`[data-drop-section="${CSS.escape(section.id)}"]`);
    const shelf = root?.querySelector<HTMLElement>("button[data-drag-part][aria-expanded]");
    if (shelf) entries.push(shelf);
    for (const group of section.groups ?? []) {
      const header = root && projectHandle(root, group.key);
      if (header) entries.push(header);
      for (const row of group.rows) entries.push(row.id);
    }
    for (const row of section.rows ?? []) entries.push(row.id);
  }
  const current = from.dataset.rowId ?? from;
  if (!entries.includes(current) && !from.matches("button")) return;
  e.preventDefault();
  document.documentElement.setAttribute(KEYBOARD_NAV, "");
  const to =
    delta === "Home" ? entries[0] : delta === "End" ? entries.at(-1) : nextRow(entries, current, delta);
  if (delta === 1 && to === current && !e.shiftKey) {
    e.currentTarget.closest("[data-focus-area]")?.querySelector<HTMLElement>('[role="separator"]')?.focus();
  } else if (typeof to === "string") {
    focusRow(to);
    return to;
  } else to?.focus();
}

export function resizeKeys(width: number, min: number, max: number, setWidth: (value: number) => void) {
  return {
    tabIndex: 0,
    "aria-valuemin": min,
    "aria-valuemax": max,
    "aria-valuenow": width,
    onKeyDown(e: React.KeyboardEvent) {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        setWidth(Math.min(max, Math.max(min, width + (e.key === "ArrowLeft" ? -10 : 10))));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.currentTarget
          .closest("[data-focus-area]")
          ?.querySelector<HTMLElement>("[data-focus-default]")
          ?.focus();
      }
    },
  };
}
