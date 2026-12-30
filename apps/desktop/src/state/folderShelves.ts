import type { SessionSummary } from "../acp/types";
import { pruneSeen } from "./recap";
import type { ProjectGroup } from "./sidebarGroups";
import { PREF, readPref, writePref } from "./sidebarPrefs";
import { type HiddenRow, hiddenCounts, type SectionId } from "./sidebarRows";
import {
  type Folder,
  folderGroups,
  groupSections,
  projectFoldersForThreads,
  readFolders,
  saveFolders,
} from "./threadFolders";

export type FolderShelf = { ids: string[]; until?: number };
export type FolderSection = { id: SectionId; items: SessionSummary[]; projects?: ProjectGroup[] };

export function markRestored(ids: string[]) {
  const restored = { ...readPref<Record<string, number>>(PREF.restored, {}) };
  for (const id of ids) restored[id] = Date.now();
  writePref(PREF.restored, pruneSeen(restored));
}

export function setFolderShelf(key: string, shelf?: FolderShelf) {
  saveFolders(readFolders().map((f) => (f.key === key ? { ...f, shelf } : f)));
}

export function folderActivity(
  section: FolderSection,
  status: (t: SessionSummary) => HiddenRow,
  keep?: string | null,
) {
  for (const group of section.projects ?? []) {
    const rows = group.items.filter((t) => t.id !== group.mainId && t.id !== keep);
    const states = rows.map(status);
    group.hidden = hiddenCounts(section.id, states);
    if (group.hidden.needs) group.needsId = rows[states.findIndex((s) => s.needs)]?.id;
  }
}

export function arrangeFolders(
  folders: Folder[],
  sections: FolderSection[],
  manual: boolean,
  now: number,
  inline = false,
  mains: Record<string, string> = {},
) {
  const section = (id: SectionId) => sections.find((s) => s.id === id)!;
  const threads = section("threads");
  const pinned = section("pinned");
  const active = [...threads.items, ...pinned.items];
  const effective = inline ? folders : projectFoldersForThreads(folders, active);
  const activeIds = new Set(active.map((t) => t.id));
  const reopened: string[] = [];
  const shelves = { settled: [] as Folder[], snoozed: [] as Folder[] };
  const visible = effective.filter((f) => {
    if (!f.shelf) return true;
    if ((f.shelf.until && f.shelf.until <= now) || f.ids.some((id) => activeIds.has(id))) {
      reopened.push(f.key);
      return true;
    }
    shelves[f.shelf.until ? "snoozed" : "settled"].push({ ...f, ids: f.shelf.ids });
    return false;
  });
  const groups = groupSections(visible, threads.items, pinned.items, manual || inline);
  if (inline) {
    for (const group of [...groups.active, ...groups.pinned]) {
      if (group.key.startsWith("folder-auto-") && group.items.length === 1) group.single = true;
      const main = mains[group.key];
      if (!main) continue;
      const index = group.items.findIndex((t) => t.id === main);
      if (index < 0) continue;
      group.mainId = main;
      if (index) group.items.unshift(...group.items.splice(index, 1));
    }
  }
  threads.projects = groups.active;
  threads.items = groups.threads;
  pinned.items = groups.pinnedItems;
  pinned.projects = groups.pinned;
  for (const id of ["settled", "snoozed"] as const) {
    const target = section(id);
    if (inline) {
      const blocks = folderGroups(folders, target.items);
      target.items = blocks.pop()!.items;
      target.projects = blocks
        .filter((g) => g.items.length || shelves[id].some((f) => f.key === g.key))
        .map((g) => ({ ...g, parked: id }));
      continue;
    }
    if (!shelves[id].length) continue;
    const grouped = folderGroups(shelves[id], target.items);
    target.items = grouped.pop()!.items;
    target.projects = grouped;
  }
  return reopened;
}
