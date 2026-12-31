import { projectName, type SessionSummary, type ThreadParent } from "../acp/types";
import { titleFrom } from "../lib/title";
import type { AppState } from "./appState";
import type { FolderShelf } from "./folderShelves";
import { projectLabel } from "./projectBook";
import { byProjectName, hostOf, type ProjectGroup, sidebarProjects } from "./sidebarGroups";
import { reorder } from "./sidebarOrder";
import { PREF, readPref, usePref, writePref } from "./sidebarPrefs";

export type Folder = {
  key: string;
  label: string;
  shelf?: FolderShelf;
  defaultCwd?: string;
  repositoryName?: string;
  looseIds?: string[];
  ids: string[];
};
const storage = "rustcode.sidebar.threadFolders";
const initial: Folder[] = [{ key: "unassigned", label: "Unassigned", ids: [] }];
const groupStorage = "rustcode.sidebar.manualGroups";
export const readLayout = (manual: boolean) => readPref(manual ? groupStorage : storage, initial);
export const readFolders = () => readLayout(inlineGroups());
export const useFolders = () => usePref(useInlineGroups() ? groupStorage : storage, initial)[0];
export const inlineGroups = () => !readPref(PREF.projectFolders, false);
export const useInlineGroups = () => !usePref(PREF.projectFolders, false)[0];

export function sidebarFolders(folders: Folder[], items: SessionSummary[]) {
  return inlineGroups() ? folders : projectFoldersForThreads(folders, items);
}

export function uniqueLabel(folders: Folder[], title: string) {
  const base = titleFrom(title, 80) || "Thread group";
  const names = new Set(folders.map((f) => f.label.toLowerCase()));
  names.add("unassigned");
  let label = base;
  for (let n = 2; names.has(label.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    label = titleFrom(base, 80 - suffix.length) + suffix;
  }
  return label;
}

export function groupRelatedThread(
  source: { id: string; title?: string; parent?: ThreadParent | string },
  id: string,
) {
  if (!inlineGroups() || source.id === id) return;
  if (source.parent && (typeof source.parent === "string" || source.parent.relationship !== "fork")) return;
  const folders = readFolders();
  if (folders.some((f) => f.ids.includes(id))) return;
  const current = folders.find((f) => f.key !== "unassigned" && f.ids.includes(source.id));
  if (current) {
    saveFolders(fileThreads(folders, current.key, [id], current.ids.length));
    return;
  }
  const label = uniqueLabel(folders, source.title || "Thread group");
  const key = `folder-auto-${crypto.randomUUID()}`;
  saveFolders(fileThreads([{ key, label, ids: [] }, ...folders], key, [source.id, id]));
}

export function folderGroups(folders: Folder[], items: SessionSummary[], manual = true): ProjectGroup[] {
  const remaining = new Map(items.map((item) => [item.id, item]));
  const take = (ids: string[]) =>
    ids.flatMap((id) => {
      const item = remaining.get(id);
      remaining.delete(id);
      return item ? [item] : [];
    });
  const groups = folders
    .filter((f) => f.key !== "unassigned")
    .map(({ key, label, ids }) => ({ key, label, items: take(ids) }));
  const loose = folders.find((f) => f.key === "unassigned") ?? initial[0]!;
  const ordered = take(loose.ids);
  groups.push({ key: loose.key, label: loose.label, items: [...remaining.values(), ...ordered] });
  if (!manual) {
    const rank = new Map(items.map((item, index) => [item.id, index]));
    for (const group of groups) group.items.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  }
  return groups;
}
export function withUnassigned(folders: Folder[]) {
  return folders.some((f) => f.key === "unassigned") ? folders : [...folders, ...initial];
}

export function fileThreads(folders: Folder[], key: string, ids: string[], index = 0, keepLoose = ids) {
  if (key !== "unassigned" && !folders.some((f) => f.key === key)) return folders;
  const groups = key === "unassigned" ? withUnassigned(folders) : folders;
  const moved = new Set(ids);
  return groups.map((f) => {
    const rest = f.ids.filter((id) => !moved.has(id));
    if (f.key === key) rest.splice(index, 0, ...moved);
    if (f.key !== "unassigned") {
      if (!f.shelf) return { ...f, ids: rest };
      const shelf =
        f.key === key && ids.length
          ? undefined
          : { ...f.shelf, ids: f.shelf.ids.filter((id) => !moved.has(id)) };
      return { ...f, ids: rest, shelf };
    }
    const loose = new Set(f.looseIds);
    if (key === f.key) for (const id of keepLoose) loose.add(id);
    else for (const id of moved) loose.delete(id);
    return { ...f, ids: rest, looseIds: [...loose] };
  });
}
let saved: ((before: Folder[], folders: Folder[], manual: boolean) => void) | undefined;

export function onFoldersSaved(listener: typeof saved) {
  saved = listener;
}

export function saveFolders(folders: Folder[], manual = inlineGroups()) {
  saved?.(readLayout(manual), folders, manual);
  applyFolders(folders, manual);
}

export function applyFolders(folders: Folder[], manual = inlineGroups()) {
  if (!manual) return writePref(storage, folders);
  const mains = readPref<Record<string, string>>(PREF.groupMains, {});
  const kept = Object.entries(mains).filter(([key, id]) =>
    folders.some((f) => f.key === key && f.ids.includes(id)),
  );
  if (kept.length !== Object.keys(mains).length) writePref(PREF.groupMains, Object.fromEntries(kept));
  writePref(groupStorage, folders);
}
export function moveFolderMember(from: string, to: string) {
  for (const manual of [true, false]) {
    const folders = readLayout(manual);
    if (
      from === to ||
      !folders.some((f) => f.ids.includes(from) || f.looseIds?.includes(from) || f.shelf?.ids.includes(from))
    )
      continue;
    const replace = (ids: string[]) => ids.filter((id) => id !== to).map((id) => (id === from ? to : id));
    saveFolders(
      folders.map((f) => ({
        ...f,
        ids: replace(f.ids),
        looseIds: f.looseIds && replace(f.looseIds),
        shelf: f.shelf && { ...f.shelf, ids: replace(f.shelf.ids) },
      })),
      manual,
    );
  }
}

export function matchingFolder(folders: Folder[], path: string) {
  if (!path) return;
  const exact = folders.filter((f) => f.key !== "unassigned" && f.defaultCwd === path);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const name = projectName(path).toLowerCase();
  const matches = folders.filter(
    (f) =>
      f.key !== "unassigned" &&
      (f.repositoryName?.toLowerCase() === name || (!f.defaultCwd && f.label.trim().toLowerCase() === name)),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function automaticFolder(
  folders: Folder[],
  {
    sessions,
    projectCwd,
    newThreadHost,
    inheritedFolder,
  }: Pick<AppState, "sessions" | "projectCwd" | "newThreadHost" | "inheritedFolder">,
) {
  const repo = sessions.find((t) => t.worktree?.repo && t.cwd === projectCwd && hostOf(t) === newThreadHost)
    ?.worktree?.repo;
  const match = matchingFolder(folders, repo || projectCwd);
  if (match) return match;
  if (inheritedFolder?.cwd === projectCwd && inheritedFolder.host === newThreadHost)
    return folders.find((f) => f.key === inheritedFolder.key);
}

export function projectFoldersForThreads(folders: Folder[], items: SessionSummary[]) {
  const filed = new Set(folders.flatMap((f) => [...f.ids, ...(f.looseIds ?? [])]));
  const additions = new Map<string, string[]>();
  for (const item of items) {
    if (filed.has(item.id)) continue;
    const match = matchingFolder(folders, item.worktree?.repo || item.cwd || "");
    if (!match) continue;
    const ids = additions.get(match.key) ?? [];
    ids.push(item.id);
    additions.set(match.key, ids);
  }
  return folders.map((f) => (additions.has(f.key) ? { ...f, ids: [...additions.get(f.key)!, ...f.ids] } : f));
}

export function groupSections(
  folders: Folder[],
  active: SessionSummary[],
  pinned: SessionSummary[],
  manual: boolean,
) {
  const pins = new Set(pinned.map((t) => t.id));
  const pinnedFolders = folders.filter((f) => f.key !== "unassigned" && f.ids.some((id) => pins.has(id)));
  const carried = new Set(pinnedFolders.flatMap((f) => f.ids));
  const members = active.filter((t) => carried.has(t.id));
  const threads = active.filter((t) => !carried.has(t.id));
  const pinnedItems = [...pinned, ...members];
  const pinnedRows = folderGroups(pinnedFolders, pinnedItems);
  pinnedRows[pinnedRows.length - 1]!.key = "loose-pinned";
  const activeRows = folderGroups(
    folders.filter((f) => !pinnedFolders.includes(f)),
    threads,
    manual,
  );
  return {
    active: activeRows,
    pinned: pinnedRows,
    threads,
    pinnedItems,
  };
}

export function dropInGroup(
  folders: Folder[],
  key: string,
  moved: string | string[],
  visible: string[],
  index: number,
) {
  const ids = typeof moved === "string" ? [moved] : moved;
  const selected = new Set(ids);
  const rest = visible.filter((id) => !selected.has(id));
  const at = visible.slice(0, index).filter((id) => !selected.has(id)).length;
  if (key === "unassigned") {
    rest.splice(at, 0, ...ids);
    return fileThreads(folders, key, rest, 0, ids);
  }
  const target = folders.find((f) => f.key === key);
  if (!target) return folders;
  const stored = target.ids.filter((id) => !selected.has(id));
  const before = rest[at];
  if (before && !stored.includes(before)) {
    rest.splice(at, 0, ...ids);
    return fileThreads(folders, key, rest);
  }
  return fileThreads(folders, key, ids, before ? stored.indexOf(before) : stored.length);
}

export function moveGroup(folders: Folder[], visible: readonly string[], key: string, index: number) {
  const byKey = new Map(folders.map((f) => [f.key, f]));
  return reorder(
    [...byKey.keys()],
    visible.filter((id) => byKey.has(id)),
    key,
    index,
  ).map((k) => byKey.get(k)!);
}

export const awaitingTitle = new Map<string, string>();

export function awaitFolderMatch(id: string, preview: string, path: string) {
  if (!readFolders().some((f) => f.key !== "unassigned")) return;
  if (matchingFolder(readFolders(), path)) return;
  if (awaitingTitle.size >= 256) awaitingTitle.delete(awaitingTitle.keys().next().value!);
  awaitingTitle.set(id, preview);
}

export function folderOrderKey(key: string) {
  const part = key.slice(key.indexOf(":") + 1);
  return key.includes(":") && !isProjectKey(part) && part !== "loose-pinned" ? part : undefined;
}

export function isProjectKey(key: string) {
  return key.startsWith("name:") || key === "no-folder:";
}

export function repositoryFolders(folders: Folder[], items: SessionSummary[]) {
  const assigned = new Set(folders.flatMap((f) => (f.key === "unassigned" ? (f.looseIds ?? []) : f.ids)));
  const candidates = items.filter((t) => !assigned.has(t.id) && (t.worktree?.repo || t.cwd));
  let next = folders;
  for (const group of byProjectName(sidebarProjects(candidates))) {
    const path = group.project ?? (group.items[0]?.worktree?.repo || group.items[0]?.cwd);
    if (!path) continue;
    const match = matchingFolder(next, path);
    const key = match?.key ?? `folder-${crypto.randomUUID()}`;
    if (!match) {
      const label = uniqueLabel(next, group.project ? projectLabel(path) : group.label);
      next = [...next, { key, label, defaultCwd: group.project, repositoryName: group.label, ids: [] }];
    }
    next = fileThreads(
      next,
      key,
      group.items.map((t) => t.id),
    );
  }
  return next;
}

export function importRepositoryFolders(items: SessionSummary[]) {
  const folders = readLayout(false);
  const next = repositoryFolders(folders, items);
  if (next !== folders) saveFolders(next, false);
  return next.length - folders.length;
}

export function migrateProjectGroups(items: SessionSummary[]) {
  if (!readPref(PREF.groupByProject, false)) return;
  importRepositoryFolders(items);
  writePref(PREF.groupByProject, false);
}
