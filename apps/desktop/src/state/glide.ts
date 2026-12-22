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

/** Converts a viewport rect into its layer's unscaled CSS pixel box. */
export function relativeBox(
  origin: Pick<DOMRect, "left" | "top" | "width" | "height">,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  offsetWidth: number,
  offsetHeight: number,
): GlideBox {
  const sx = offsetWidth > 0 && origin.width > 0 ? origin.width / offsetWidth : 1;
  const sy = offsetHeight > 0 && origin.height > 0 ? origin.height / offsetHeight : 1;
  return {
    x: (rect.left - origin.left) / sx,
    y: (rect.top - origin.top) / sy,
    width: rect.width / sx,
    height: rect.height / sy,
  };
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

export function hoverBloom(box: GlideBox, x: number, y: number, dx: number, dy: number): Keyframe[] {
  const { width, height } = box;
  const speed = Math.hypot(dx, dy);
  if (!speed || !width || !height) return [];
  const left = Math.max(0, Math.min(width, x - box.x));
  const top = Math.max(0, Math.min(height, y - box.y));
  const drift = height / speed;
  return [
    { clipPath: `ellipse(0px 0px at ${left}px ${top}px)` },
    {
      offset: 0.45,
      clipPath: `ellipse(${width * 0.32}px ${height}px at ${left + dx * drift}px ${top + dy * drift}px)`,
    },
    { clipPath: "ellipse(75% 75% at 50% 50%)" },
  ];
}
