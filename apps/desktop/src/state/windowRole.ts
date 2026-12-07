/** Which window this is, primary or secondary, and what waits for it to become primary. */

import { isTauri } from "../acp/transport";

let currentWindowLabel: string | null = null;
let primaryWindowLabel: string | null = "main";

let roleKnown = !isTauri();
let roleChanges = 0;
let waitingForPrimary: (() => void)[] = [];

/** Overrides the window role state for unit tests. */
export function setWindowRoleForTests(current: string | null, primary: string | null, known = true): void {
  currentWindowLabel = current;
  primaryWindowLabel = primary;
  roleKnown = known;
  roleChanges = 0;
  waitingForPrimary = [];
}

/** Whether this window's primary/secondary role has been resolved. */
export function isWindowRoleKnown(): boolean {
  return roleKnown;
}

/** How many primary-window role updates this window has observed. */
export function primaryRoleChanges(): number {
  return roleChanges;
}

/**
 * Run `start` in the primary window only: now when this window is primary, else once it becomes
 * primary (the one before it closed). Background loops that talk to every machine start this way,
 * so a second window does not run them twice.
 */
export function whenPrimaryWindow(start: () => void): void {
  if (roleKnown && isPrimaryWindow()) start();
  else waitingForPrimary.push(start);
}

/** The window's role is known or changed: start what waits for the primary window. */
export function primaryWindowChanged(primary: string | null): void {
  if (primary) primaryWindowLabel = primary;
  roleKnown = true;
  roleChanges += 1;
  if (!isPrimaryWindow()) return;
  const waiting = waitingForPrimary;
  waitingForPrimary = [];
  for (const start of waiting) start();
}

/** Whether this window is currently the primary app window for background side effects. */
export function isPrimaryWindow(): boolean {
  if (!isTauri()) {
    if (currentWindowLabel !== null && primaryWindowLabel !== null) {
      return currentWindowLabel === primaryWindowLabel;
    }
    return true;
  }
  if (!roleKnown) return false;
  if (!currentWindowLabel || !primaryWindowLabel) return true;
  return currentWindowLabel === primaryWindowLabel;
}

/** Records this window's label once the shell reports it. */
export function setCurrentWindowLabel(label: string): void {
  currentWindowLabel = label;
}
