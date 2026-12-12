/** Where a highlight is drawn, in its layer's pixels. */
export interface GlideBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How a highlight reaches its place: it is there already, it goes at once, or it slides. */
export type GlideMotion = "keep" | "jump" | "glide";

export function sameBox(a: GlideBox | undefined, b: GlideBox): boolean {
  return !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * A highlight slides only from one row to another. One that was not showing starts on its row, and
 * one whose row moved under it (a fold, a resize, a reorder) goes along at once, unless it is still
 * on its way there: it then slides on to where the row is now.
 */
export function glideMotion({
  shown,
  sameRow,
  moved,
  underway,
}: {
  shown: boolean;
  sameRow: boolean;
  moved: boolean;
  underway: boolean;
}): GlideMotion {
  if (!shown) return "jump";
  if (!sameRow) return "glide";
  if (!moved) return "keep";
  return underway ? "glide" : "jump";
}

/** The side of a highlight the pointer came in or went out by. */
export type GlideEdge = "top" | "right" | "bottom" | "left";

/**
 * The side of `box` the point at `x`, `y` (in the box's pixels) is nearest to, or has crossed: a
 * point outside lies past the side it left by, so that side wins over the ones it is still within.
 */
export function nearestEdge(box: GlideBox, x: number, y: number): GlideEdge {
  const distances: [GlideEdge, number][] = [
    ["top", y - box.y],
    ["bottom", box.y + box.height - y],
    ["left", x - box.x],
    ["right", box.x + box.width - x],
  ];
  return distances.reduce((near, next) => (next[1] < near[1] ? next : near))[0];
}

/** A highlight folded flat against one side: where it grows from, and what it shrinks back to. */
export function foldedAgainst(edge: GlideEdge): string {
  const inset = { top: "0 0 100% 0", right: "0 0 0 100%", bottom: "100% 0 0 0", left: "0 100% 0 0" }[edge];
  return `inset(${inset})`;
}
