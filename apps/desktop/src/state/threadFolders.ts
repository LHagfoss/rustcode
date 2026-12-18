import type { SessionSummary } from "../acp/types";
import type { ProjectGroup } from "./sidebarGroups";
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
  const next = folders.filter((f) => f !== folder);
  if (action === "create") {
    if (!label || label.length > 80 || folder) return "Choose a unique folder name of 1–80 characters.";
    next.splice(position - 1, 0, { key: `folder-${crypto.randomUUID()}`, label, ids: [] });
  } else {
    if (!folder)
      return "Custom sidebar folder not found. Projects are separate. List or create a folder first.";
    if (action === "move") {
      saveFolders(fileThreads(folders, folder.key, ids, position - 1));
      writePref(PREF.groupByProject, false);
      return;
    }
    if (action === "reorder") next.splice(position - 1, 0, folder);
    else if (action !== "delete" || folder.key === "unassigned") return "Cannot delete Unassigned.";
  }
  saveFolders(next);
  writePref(PREF.groupByProject, false);
}
