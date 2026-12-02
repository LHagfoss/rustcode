/**
 * The desktop's project mark rules (`apps/desktop/src/ui/ProjectMark.tsx`), so a
 * project wears the same initials and the same tint on the phone as on the Mac.
 */

/**
 * A project's initials: the first letter of its first two words ("Rust Code" is
 * RC), else the first and last letter of its one word ("rustcode" is RE).
 */
export function projectInitials(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const first = words[0];
  if (!first) return '?';
  const letters = [...first];
  const head = letters[0] ?? '?';
  const tail = letters[letters.length - 1] ?? head;
  if (words.length > 1) return (head + (words[1]?.charAt(0) ?? '')).toUpperCase();
  return (letters.length > 2 ? head + tail : letters.join('')).toUpperCase();
}

/** How many tints a mark picks from: accent, success, warning, danger, neutral. */
export const PROJECT_TINTS = 5;

/** Which tint a name gets: the desktop's small hash, so it matches the Mac. */
export function projectTintIndex(name: string): number {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) % 9973;
  return hash % PROJECT_TINTS;
}
