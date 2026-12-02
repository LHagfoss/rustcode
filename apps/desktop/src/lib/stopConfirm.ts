/**
 * Stopping a turn from the keyboard takes two presses of Escape, so a press meant to
 * clear a draft or dismiss a hint never kills a turn on its own. The window is long
 * enough for a deliberate second press and short enough that a stray one, minutes
 * later, only arms the hint again.
 */
export const STOP_CONFIRM_MS = 2000;

export type EscapeStop = "arm" | "stop";

/** What an Escape pressed while a turn runs does, given when the previous one armed it. */
export function escapeStop(
  armedAt: number | null,
  now: number,
  windowMs: number = STOP_CONFIRM_MS,
): EscapeStop {
  if (armedAt === null) return "arm";
  const elapsed = now - armedAt;
  return elapsed >= 0 && elapsed <= windowMs ? "stop" : "arm";
}
