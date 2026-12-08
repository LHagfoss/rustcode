// The sidebar's project folders, for the "Group by project" pref. The list is one flat list of
// every computer's threads (docs/desktop.md › Several machines); matching folder names share a group.

import type { SessionSummary } from "../acp/types";
import { projectName } from "../acp/types";
import { LOCAL_HOST } from "./threadKeys";

/** One project's rows. */
export interface ProjectGroup {
  /** The folder name shared across machines. */
  key: string;
  label: string;
  items: SessionSummary[];
  /** The folder the group's threads run in on this computer: what **New thread** under it starts on. */
  project?: string;
}

/** A thread's machine: its host, or this computer when the list came from here. */
export function hostOf(session: Pick<SessionSummary, "host">): string {
  return session.host ?? LOCAL_HOST;
}

/** Group matching folder names across computers. Worktrees belong to their repository. */
export function sidebarProjects(items: readonly SessionSummary[]): ProjectGroup[] {
  const projects = new Map<string, ProjectGroup>();
  for (const item of items) {
    const project = item.worktree?.repo || item.cwd || "";
    const label = project ? projectName(project) : "No folder";
    const key = project ? `name:${label}` : "no-folder:";
    const group = projects.get(key) ?? { key, label, items: [] };
    group.items.push(item);
    if (!group.project && hostOf(item) === LOCAL_HOST && project) group.project = project;
    projects.set(key, group);
  }
  return [...projects.values()];
}

/** What dropping a thread on a project's group does: move it there, nothing, or why it cannot. */
export type ProjectDrop =
  | { kind: "move"; path: string }
  | { kind: "none" }
  | { kind: "blocked"; reason: string };

const folderOf = (s: Pick<SessionSummary, "cwd" | "worktree">) =>
  (s.worktree?.repo || s.cwd || "").replace(/\/+$/, "");

/**
 * A thread dropped on a project's group moves to that project's folder on the thread's own
 * machine: a group shares a name across computers, and a thread cannot change machine by a drop.
 */
export function projectDrop(
  group: Pick<ProjectGroup, "items">,
  thread: Pick<SessionSummary, "host" | "cwd" | "worktree">,
): ProjectDrop {
  const host = hostOf(thread);
  const there = group.items.map((s) => (hostOf(s) === host ? folderOf(s) : "")).find(Boolean);
  if (!there) {
    if (!group.items.some((s) => folderOf(s))) return { kind: "none" };
    return { kind: "blocked", reason: "That project has no folder on this thread's computer." };
  }
  return there === folderOf(thread) ? { kind: "none" } : { kind: "move", path: there };
}

/**
 * The folders A–Z by name, whatever the rows' sort: a folder never jumps when one of its threads
 * starts or finishes. Names with equal sort order keep a fixed order by key.
 */
export function byProjectName(groups: ProjectGroup[]): ProjectGroup[] {
  return groups.sort(
    (a, b) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

/** Count threads in the active filter once, even when they have several inbox items. */
export function filteredNeedsCount(items: readonly { threadId: string }[], ids: ReadonlySet<string>): number {
  return new Set(items.filter((item) => ids.has(item.threadId)).map((item) => item.threadId)).size;
}
