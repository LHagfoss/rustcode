import { projectName, type SessionSummary } from "../acp/types";
import { projectLabel } from "./projectBook";
import { byProjectName, type ProjectGroup, sidebarProjects } from "./sidebarGroups";
import { reorder } from "./sidebarOrder";
import { PREF, readPref, usePref, writePref } from "./sidebarPrefs";

export type Folder = {
  key: string;
  label: string;
  defaultCwd?: string;
  repositoryName?: string;
  looseIds?: string[];
  looseBefore?: number;
  ids: string[];
};
const storage = "rustcode.sidebar.threadFolders";
const initial: Folder[] = [{ key: "unassigned", label: "Unassigned", ids: [] }];
export const readFolders = () => readPref(storage, initial);
export const useFolders = () => usePref(storage, initial)[0];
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
export function fileThreads(folders: Folder[], key: string, ids: string[], index = 0, keepLoose = ids) {
  if (!folders.some((f) => f.key === key)) return folders;
  const moved = new Set(ids);
  return folders.map((f) => {
    const rest = f.ids.filter((id) => !moved.has(id));
    if (f.key === key) rest.splice(index, 0, ...moved);
    if (f.key !== "unassigned") return { ...f, ids: rest };
    const loose = new Set(f.looseIds);
    if (key === f.key) for (const id of keepLoose) loose.add(id);
    else for (const id of moved) loose.delete(id);
    return { ...f, ids: rest, looseIds: [...loose] };
  });
}
export function saveFolders(folders: Folder[]) {
  writePref(storage, folders);
}
export function changeFolder(action: string, name: string, ids: string[] = [], position = 1) {
  const folders = readFolders();
  const label = name.trim();
  const folder = folders.find((f) => f.label.toLowerCase() === label.toLowerCase());
  let next = folders.filter((f) => f !== folder);
  if (action === "create") {
    if (!label || label.length > 80 || folder) return "Choose a unique folder name of 1–80 characters.";
    const key = `folder-${crypto.randomUUID()}`;
    next.splice(position - 1, 0, { key, label, ids: [] });
    next = fileThreads(next, key, ids);
  } else {
    if (!folder) return "Custom sidebar folder not found. List or create a folder first.";
    if (action === "move") {
      next = fileThreads(folders, folder.key, ids, position - 1);
    } else if (action === "reorder") next.splice(position - 1, 0, folder);
    else if (action !== "delete" || folder.key === "unassigned") return "Cannot delete Unassigned.";
  }
  saveFolders(next);
}

function inlineFolders(
  groups: ProjectGroup[],
  threads: SessionSummary[],
  folders: Folder[],
  manual: boolean,
) {
  const loose = groups.pop()!;
  const rank = new Map(threads.map((t, i) => [t.id, i]));
  const first = (g: ProjectGroup) => (g.items.length ? rank.get(g.items[0]!.id)! : -1);
  if (!manual) groups.sort((a, b) => first(a) - first(b));
  const positions = new Map(folders.map((f) => [f.key, f.looseBefore ?? 0]));
  const rows: ProjectGroup[] = [];
  let start = 0;
  function appendLoose(end: number) {
    if (end > start) rows.push({ ...loose, runKey: `loose-${start}`, items: loose.items.slice(start, end) });
    start = end;
  }
  for (const group of groups) {
    let end = start;
    if (manual) end = Math.max(start, Math.min(loose.items.length, positions.get(group.key) ?? 0));
    else while (end < loose.items.length && rank.get(loose.items[end]!.id)! < first(group)) end++;
    appendLoose(end);
    rows.push(group);
  }
  appendLoose(loose.items.length);
  if (!loose.items.length) rows.push(loose);
  return rows;
}

export function matchingFolder(folders: Folder[], path: string) {
  if (!path) return;
  const name = projectName(path).toLowerCase();
  const matches = folders.filter(
    (f) =>
      f.key !== "unassigned" &&
      (f.defaultCwd === path ||
        f.repositoryName?.toLowerCase() === name ||
        (!f.defaultCwd && f.label.trim().toLowerCase() === name)),
  );
  return matches.length === 1 ? matches[0] : undefined;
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
    active: inlineFolders(activeRows, threads, folders, manual),
    pinned: pinnedRows,
    threads,
    pinnedItems,
  };
}

export function dropInGroup(folders: Folder[], key: string, id: string, visible: string[], index: number) {
  const target = folders.find((f) => f.key === key);
  if (!target) return folders;
  if (key === "unassigned") {
    const ids = visible.filter((x) => x !== id);
    ids.splice(index, 0, id);
    return fileThreads(folders, key, ids, 0, [id]);
  }
  const before = visible[index];
  const at = before ? target.ids.indexOf(before) : target.ids.length;
  return fileThreads(folders, key, [id], Math.max(0, at));
}

export function moveGroup(folders: Folder[], visible: readonly string[], key: string, index: number) {
  const byKey = new Map(folders.map((f) => [f.key, f]));
  const ordered = visible.filter((id) => id !== key);
  ordered.splice(index, 0, key);
  const keys = visible.filter((id) => byKey.has(id));
  const position = ordered.slice(0, index).filter((id) => byKey.has(id)).length;
  if (keys.length !== visible.length) {
    let looseBefore = 0;
    for (const id of ordered) {
      const folder = byKey.get(id);
      if (folder) byKey.set(id, { ...folder, looseBefore });
      else looseBefore++;
    }
  }
  return reorder([...byKey.keys()], keys, key, position).map((k) => byKey.get(k)!);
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
      const base = (group.project ? projectLabel(path) : group.label).trim().slice(0, 80);
      let label = base;
      for (let n = 2; next.some((f) => f.label.toLowerCase() === label.toLowerCase()); n++) {
        const suffix = ` (${n})`;
        label = base.slice(0, 80 - suffix.length) + suffix;
      }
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
  const folders = readFolders();
  const next = repositoryFolders(folders, items);
  if (next !== folders) saveFolders(next);
  return next.length - folders.length;
}

export function migrateProjectGroups(items: SessionSummary[]) {
  if (!readPref(PREF.groupByProject, false)) return;
  importRepositoryFolders(items);
  writePref(PREF.groupByProject, false);
}
