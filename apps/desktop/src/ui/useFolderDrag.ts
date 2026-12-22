import { pruneSeen } from "../state/recap";
import type { ProjectGroup } from "../state/sidebarGroups";
import { reorder, type SidebarOrder } from "../state/sidebarOrder";
import { PREF, readPref, useSidebarSort, writePref } from "../state/sidebarPrefs";
import {
  askCustomSnooze,
  setPinned,
  setSectionOrder,
  settleThreads,
  snoozeThread,
  unsettleThreads,
  useApp,
} from "../state/store";
import {
  dropInGroup,
  fileThreads,
  folderOrderKey,
  moveGroup,
  readFolders,
  saveFolders,
} from "../state/threadFolders";
import { openGroupEditor } from "./FolderControls";
import { type DragHome, useThreadDrag } from "./sidebarDrag";

export function dragGroups(groups: ProjectGroup[]) {
  const loose = groups.filter((g) => g.key === "unassigned");
  if (loose.length < 2) return groups;
  return [
    ...groups.filter((g) => g.key !== "unassigned"),
    { ...loose[0]!, items: loose.flatMap((g) => g.items) },
  ];
}

export function useFolderDrag(
  list: React.RefObject<HTMLElement | null>,
  homes: Map<string, DragHome>,
  sections: { id: string; projects?: ProjectGroup[] }[],
  layout: SidebarOrder,
) {
  const [sort] = useSidebarSort();

  function orderRows(key: string, ids: string[]) {
    const folder = folderOrderKey(key);
    if (folder) saveFolders(fileThreads(readFolders(), folder, ids, 0, []));
    else setSectionOrder(key === "pinned:loose-pinned" ? "pinned" : key, ids);
  }
  const drag = useThreadDrag({
    list,
    homeOf: (id) => homes.get(id),
    drop: (home, id, index) =>
      orderRows(
        home.key,
        reorder(folderOrderKey(home.key) ? home.ids : (layout[home.key] ?? []), home.ids, id, index),
      ),
    dropInto: (id, key, index) => {
      const home = homes.get(id)?.key;
      if (!home) return;
      if (key === "drop-loose-space") return saveFolders(fileThreads(readFolders(), "unassigned", [id]));
      if (key === "drop-new-folder") return openGroupEditor([id]);
      if (key === "drop-snooze") return askCustomSnooze(id);
      if (key === "drop-settled") return void settleThreads([id]);
      if (home === "settled" || home === "snoozed") {
        writePref(
          PREF.restored,
          pruneSeen({ ...readPref<Record<string, number>>(PREF.restored, {}), [id]: Date.now() }),
        );
      }
      if (home === "settled") unsettleThreads([id], { quiet: true });
      if (home === "snoozed") void snoozeThread(id, null);
      const wasPinned = useApp.getState().pinned.includes(id);
      if (key === "drop-pin" || key === "drop-active") {
        if (wasPinned !== (key === "drop-pin")) setPinned([id], key === "drop-pin");
        return;
      }
      if (key === "threads" || key === "pinned") {
        if (wasPinned !== (key === "pinned")) setPinned([id], key === "pinned");
        if (key === "pinned" || sort === "manual") {
          const ids = [...homes].filter(([, h]) => h.key === key).map(([row]) => row);
          setSectionOrder(key, reorder(layout[key] ?? [], ids, id, index));
        }
        return;
      }
      const section = sections.find((s) => s.projects?.some((p) => p.key === key));
      const group = dragGroups(section?.projects ?? []).find((p) => p.key === key);
      if (!section || !group) return;
      const visible = group.items.map((t) => t.id);
      if (key === "loose-pinned") {
        saveFolders(fileThreads(readFolders(), "unassigned", [id]));
        setSectionOrder("pinned", reorder(layout.pinned ?? [], visible, id, index));
      } else {
        saveFolders(dropInGroup(readFolders(), key, id, visible, index));
      }
      if (wasPinned !== (section.id === "pinned")) setPinned([id], section.id === "pinned");
    },
  });
  const projectDrag = useThreadDrag({
    list,
    rowAttribute: "data-project-id",
    handleSelector: "[data-project-handle]",
    homeOf: (key) => {
      const section = sections.find((s) => s.projects?.some((p) => p.key === key));
      const ids =
        section?.projects?.flatMap((p) =>
          p.key === "unassigned"
            ? p.items.map((t) => `row:${t.id}`)
            : p.key === "loose-pinned"
              ? []
              : [p.key],
        ) ?? [];
      return { key: "projects", ids, fixed: section?.id === "threads" && sort !== "manual" };
    },
    drop: (home, id, index) => saveFolders(moveGroup(readFolders(), home.ids, id, index)),
  });
  return { orderRows, drag, projectDrag };
}
