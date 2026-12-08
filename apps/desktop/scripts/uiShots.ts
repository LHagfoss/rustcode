/** A channel may move this much (of 255) without counting: blur and dithering stay under it. */
export const TOLERANCE = 16;
/** A view counts as changed past this many moved pixels, so a stray edge pixel does not. */
export const MIN_PIXELS = 24;

/** Pixels whose red, green or blue moved more than `tolerance` between two RGBA buffers. */
export function countDiffering(a: ArrayLike<number>, b: ArrayLike<number>, tolerance: number): number {
  if (a.length !== b.length) return Math.max(a.length, b.length) / 4;
  let count = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      if (Math.abs((a[i + c] as number) - (b[i + c] as number)) > tolerance) {
        count++;
        break;
      }
    }
  }
  return count;
}

/** Views (by file name) whose pictures differ, appeared or disappeared; `moved` counts a pair's differing pixels. */
export async function changedShots(
  before: Map<string, Buffer>,
  after: Map<string, Buffer>,
  moved: (a: Buffer, b: Buffer) => Promise<number>,
): Promise<string[]> {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changed: string[] = [];
  for (const name of names) {
    const a = before.get(name);
    const b = after.get(name);
    if (!a || !b || (!a.equals(b) && (await moved(a, b)) > MIN_PIXELS)) changed.push(name);
  }
  return changed;
}

export function summaryFor(changed: string[], total: number): string {
  if (total === 0) return "No UI screenshots were captured. See the capture step log.\n";
  if (changed.length === 0) return `None of the ${total} captured UI views changed.\n`;
  return [
    `**UI screenshots**: ${changed.length} of ${total} captured views changed (mock build, 1512×945).`,
    "",
    ...changed.map((file) => `- ${file.replace(/\.png$/, "")}`),
    "",
  ].join("\n");
}
