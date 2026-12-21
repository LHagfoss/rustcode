import type { ThreadState } from "./thread";

const STREAMING_KEYS = new Set<string>(["items", "toolIndex", "usage"]);

/**
 * Returns whether two thread snapshots have the same shell state outside
 * streaming transcript updates (`items`, `toolIndex`, and `usage`), while
 * still noticing the empty-to-non-empty item transition.
 */
export function sameThreadShell(a: ThreadState | undefined, b: ThreadState | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.items.length > 0 !== b.items.length > 0) return false;
  for (const key of Object.keys(a) as (keyof ThreadState)[]) {
    if (!STREAMING_KEYS.has(key) && a[key] !== b[key]) return false;
  }
  for (const key of Object.keys(b) as (keyof ThreadState)[]) {
    if (!STREAMING_KEYS.has(key) && a[key] !== b[key]) return false;
  }
  return true;
}
