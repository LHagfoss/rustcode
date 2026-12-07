/**
 * Threads and project folders hidden from this computer's sidebar. Kept in this computer's app
 * storage and never sent to a machine: a thread hidden here still shows on every other computer,
 * and stays on its machine untouched. To take a thread out of every list, settle it instead.
 * "Show hidden" in the sidebar's filter menu brings them back into view to unhide.
 */

import type { SessionSummary } from "../acp/types";
import { projectName } from "../acp/types";
import { PREF, readPref, writePref } from "./sidebarPrefs";
import { toast } from "./toastActions";

const NONE: readonly string[] = [];

/** The sidebar group key a thread's folder has (`state/sidebarGroups.ts`). */
export function folderKeyOf(session: Pick<SessionSummary, "cwd" | "worktree">): string {
  const project = session.worktree?.repo || session.cwd || "";
  return project ? `name:${projectName(project)}` : "no-folder:";
}

/** Whether a row is hidden on this computer, by itself or by its folder. */
export function isHiddenHere(
  session: Pick<SessionSummary, "id" | "cwd" | "worktree">,
  threads: readonly string[],
  folders: readonly string[],
): boolean {
  return threads.includes(session.id) || folders.includes(folderKeyOf(session));
}

/** The rows the sidebar draws: all of them with "Show hidden" on, else the ones not hidden here. */
export function withoutHidden<T extends Pick<SessionSummary, "id" | "cwd" | "worktree">>(
  sessions: readonly T[],
  threads: readonly string[],
  folders: readonly string[],
  showHidden: boolean,
): readonly T[] {
  if (showHidden || (!threads.length && !folders.length)) return sessions;
  return sessions.filter((s) => !isHiddenHere(s, threads, folders));
}

function toggled(key: string, id: string, hide: boolean): void {
  const before = readPref<string[]>(key, NONE as string[]);
  const next = hide ? [...before.filter((x) => x !== id), id] : before.filter((x) => x !== id);
  writePref(key, next);
}

/** Hide threads from this computer's sidebar, or show them again. */
export function hideThreadsHere(ids: readonly string[], hide: boolean): void {
  for (const id of ids) toggled(PREF.hiddenThreads, id, hide);
  if (!hide) return;
  toast(
    ids.length === 1 ? "Thread hidden on this computer." : `${ids.length} threads hidden on this computer.`,
    "info",
    { action: { label: "Undo", run: () => hideThreadsHere(ids, false) } },
  );
}

/** Hide a project folder from this computer's sidebar, or show it again. */
export function hideFolderHere(key: string, label: string, hide: boolean): void {
  toggled(PREF.hiddenFolders, key, hide);
  if (!hide) return;
  toast(`${label} hidden on this computer. Show it again from the filter menu.`, "info", {
    action: { label: "Undo", run: () => hideFolderHere(key, label, false) },
  });
}
