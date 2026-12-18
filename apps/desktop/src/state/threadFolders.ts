import type { SessionSummary } from "../acp/types";
import type { ProjectGroup } from "./sidebarGroups";
import { reorder } from "./sidebarOrder";
import { PREF, readPref, usePref, writePref } from "./sidebarPrefs";

export type Folder = { key: string; label: string; ids: string[] };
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
export function fileThreads(folders: Folder[], key: string, ids: string[], index = 0) {
  if (!folders.some((f) => f.key === key)) return folders;
  const moved = new Set(ids);
  return folders.map((f) => {
    const rest = f.ids.filter((id) => !moved.has(id));
    if (f.key === key) rest.splice(index, 0, ...moved);
    return { ...f, ids: rest };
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
    if (!folder)
      return "Custom sidebar folder not found. Projects are separate. List or create a folder first.";
    if (action === "move") {
      next = fileThreads(folders, folder.key, ids, position - 1);
    } else if (action === "reorder") next.splice(position - 1, 0, folder);
    else if (action !== "delete" || folder.key === "unassigned") return "Cannot delete Unassigned.";
  }
  saveFolders(next);
  writePref(PREF.groupByProject, false);
}

export function renameGroup(key: string, name: string) {
  const folders = readFolders();
  const label = name.trim();
  if (
    !label ||
    label.length > 80 ||
    folders.some((f) => f.key !== key && f.label.toLowerCase() === label.toLowerCase())
  )
    return "Choose a unique folder name of 1–80 characters.";
  saveFolders(folders.map((f) => (f.key === key ? { ...f, label } : f)));
}

export function groupSections(
  folders: Folder[],
  active: SessionSummary[],
  pinned: SessionSummary[],
  manual: boolean,
) {
  const pins = new Set(pinned.map((t) => t.id));
  const pinGroups = new Set(
    folders.filter((f) => f.key !== "unassigned" && f.ids.some((id) => pins.has(id))).map((f) => f.key),
  );
  const carried = new Set(folders.filter((f) => pinGroups.has(f.key)).flatMap((f) => f.ids));
  const members = active.filter((t) => carried.has(t.id));
  const threads = active.filter((t) => !carried.has(t.id));
  const pinnedItems = [...pinned, ...members];
  const pinnedFolders = folders.filter((f) => pinGroups.has(f.key));
  const pinnedRows = folderGroups(pinnedFolders, pinnedItems);
  pinnedRows[pinnedRows.length - 1]!.key = "loose-pinned";
  return {
    active: folderGroups(
      folders.filter((f) => !pinGroups.has(f.key)),
      threads,
      manual,
    ),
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
    return fileThreads(folders, key, ids);
  }
  const before = visible[index];
  const at = before ? target.ids.indexOf(before) : target.ids.length;
  return fileThreads(folders, key, [id], Math.max(0, at));
}

export function moveGroup(folders: Folder[], visible: readonly string[], key: string, index: number) {
  const byKey = new Map(folders.map((f) => [f.key, f]));
  return reorder([...byKey.keys()], visible, key, index).map((k) => byKey.get(k)!);
}
