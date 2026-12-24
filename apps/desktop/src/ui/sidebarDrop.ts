import { insertIndex } from "../state/headerButtons";

export type DropSlot = { index: number; edge: number };
type Box = { top: number; height: number; index: number };

export function dropSlot(rows: Box[], y: number, fallback: number, afterPrevious = false): DropSlot {
  const at = insertIndex(rows, y);
  const previous = rows[at - 1];
  if (afterPrevious && previous) return { index: previous.index + 1, edge: previous.top + previous.height };
  const next = rows[at];
  if (next) return { index: next.index, edge: next.top };
  const last = rows.at(-1);
  return last ? { index: last.index + 1, edge: last.top + last.height } : { index: 0, edge: fallback };
}

export function folderGap(slot: DropSlot, last: Box, sourceTop: number, height: number, gap: number) {
  const down = slot.edge > sourceTop;
  const room = height + gap;
  const top = slot.edge + (slot.index > last.index ? gap : 0) - (down ? room : 0);
  return { top, start: down ? -room : 0, end: down ? 0 : -room };
}

export function folderGhost(
  pointerX: number,
  row: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
  width: number,
  height: number,
  bottom: number,
) {
  const x = Math.max(row.left, Math.min(pointerX + 8, row.right - width));
  const below = row.bottom + 6;
  return { x, y: below + height <= bottom ? below : row.top - height - 6 };
}

export function sectionDrop(home: string, section: string, grouped: boolean) {
  if (home.split(":")[0] === section) return;
  if (section === "settled") return "drop-settled";
  if (section === "pinned") return grouped ? "drop-pin" : "pinned";
  if (section === "threads") return grouped ? "drop-active" : "threads";
}

export function groupEdge(top: number, height: number, delta: number) {
  return top + delta + (delta > 0 ? height : 0);
}

export function layoutTop(el: HTMLElement, list: HTMLElement) {
  let top = 0;
  for (
    let node: HTMLElement | null = el;
    node && node !== list;
    node = node.offsetParent as HTMLElement | null
  ) {
    top += node.offsetTop;
  }
  return top;
}
