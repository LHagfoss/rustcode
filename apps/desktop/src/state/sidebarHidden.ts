/**
 * The threads this computer's lists draw (`state/threadVisibility.ts`), and project folders hidden
 * from its sidebar. A hidden folder is kept in this computer's app storage and never sent to a
 * machine. "Show hidden" in the sidebar's filter menu brings everything back into view.
 */

import { useMemo } from "react";
import type { SessionSummary } from "../acp/types";
import { projectName } from "../acp/types";
import { cachedTranscriptKeys } from "./machineCache";
import { useMachines } from "./machines";
import { PREF, readPref, usePref, writePref } from "./sidebarPrefs";
import { useApp } from "./store";
import { shownHere, useVisibility } from "./threadVisibility";
import { toast } from "./toastActions";

/** The sidebar group key a thread's folder has (`state/sidebarGroups.ts`). */
export function folderKeyOf(session: Pick<SessionSummary, "cwd" | "worktree" | "host">): string {
  const project = session.worktree?.repo || session.cwd || "";
  if (!project) return "no-folder:";
  return session.host ? `remote:${session.host}:${projectName(project)}` : `name:${projectName(project)}`;
}

export function availableOffline(
  rows: SessionSummary[],
  away: ReadonlySet<string>,
  disk: Record<string, ReadonlySet<string>>,
  hidden: readonly string[],
  cached: ReadonlySet<string>,
  open: (key: string) => boolean,
) {
  if (!away.size) return rows;
  const excluded = new Set(hidden);
  return rows.filter(
    ({ id, host }) =>
      !host || !away.has(host) || (!excluded.has(id) && (disk[host]?.has(id) || cached.has(id) || open(id))),
  );
}

const NONE: string[] = [];

/** The threads of a list this computer shows. */
export function useShownThreads(sessions: SessionSummary[]): SessionSummary[] {
  const visibility = useVisibility();
  const links = useApp((s) => s.links.links);
  const offline = useMachines((s) => s.offlineSince);
  const disk = useMachines((s) => s.diskCopies);
  const [hidden] = usePref(PREF.hiddenOffline, NONE);
  return useMemo(() => {
    const rows = shownHere(sessions, visibility, links, folderKeyOf);
    const away = new Set(Object.keys(offline));
    if (!away.size) return rows;
    const threads = useApp.getState().threads;
    return availableOffline(
      rows,
      away,
      disk,
      hidden,
      cachedTranscriptKeys(),
      (id) => !!threads[id]?.items.length,
    );
  }, [sessions, visibility, links, offline, disk, hidden]);
}

/** Hide a project folder from this computer's sidebar, or show it again. */
export function hideFolderHere(key: string, label: string, hide: boolean): void {
  const before = readPref<string[]>(PREF.hiddenFolders, []).filter((x) => x !== key);
  writePref(PREF.hiddenFolders, hide ? [...before, key] : before);
  if (!hide) return;
  toast(`${label} hidden on this computer. Show it again from the filter menu.`, "info", {
    action: { label: "Undo", run: () => hideFolderHere(key, label, false) },
  });
}
