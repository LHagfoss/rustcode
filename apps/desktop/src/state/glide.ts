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
