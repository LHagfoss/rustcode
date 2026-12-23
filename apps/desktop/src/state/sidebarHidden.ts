/**
 * The threads this computer's lists draw (`state/threadVisibility.ts`), and project folders hidden
 * from its sidebar. A hidden folder is kept in this computer's app storage and never sent to a
 * machine. "Show hidden" in the sidebar's filter menu brings everything back into view.
 */

import { useMemo } from "react";
import type { SessionSummary } from "../acp/types";
import { projectName } from "../acp/types";
import { PREF, readPref, writePref } from "./sidebarPrefs";
import { useApp } from "./store";
import { shownHere, useVisibility } from "./threadVisibility";
import { toast } from "./toastActions";

/** The sidebar group key a thread's folder has (`state/sidebarGroups.ts`). */
export function folderKeyOf(session: Pick<SessionSummary, "cwd" | "worktree" | "host">): string {
  const project = session.worktree?.repo || session.cwd || "";
  if (!project) return "no-folder:";
  return session.host ? `remote:${session.host}:${projectName(project)}` : `name:${projectName(project)}`;
}

/** The threads of a list this computer shows. */
export function useShownThreads(sessions: SessionSummary[]): SessionSummary[] {
  const visibility = useVisibility();
  const links = useApp((s) => s.links.links);
  return useMemo(() => shownHere(sessions, visibility, links, folderKeyOf), [sessions, visibility, links]);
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
