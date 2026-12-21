import type { ProjectGroup } from "../state/sidebarGroups";
import { reorder, type SidebarOrder } from "../state/sidebarOrder";
import { useSidebarSort } from "../state/sidebarPrefs";
import {
  askCustomSnooze,
  setPinned,
  setSectionOrder,
  settleThreads,
  snoozeThread,
  unsettleThreads,
} from "../state/store";
import {
  dropInGroup,
  fileThreads,
  folderOrderKey,
  isProjectKey,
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
  searched: boolean,
  sections: { id: string; projects?: ProjectGroup[] }[],
  mode: "projects" | "folders" | "flat",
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
    enabled: !searched,
    drop: (home, id, index) =>
      orderRows(
        home.key,
        reorder(folderOrderKey(home.key) ? home.ids : (layout[home.key] ?? []), home.ids, id, index),
      ),
    dropInto: (id, key, index) => {
      const home = homes.get(id)?.key;
      if (key === "drop-loose-space") return saveFolders(fileThreads(readFolders(), "unassigned", [id]));
      if (key === "drop-new-folder") return openGroupEditor([id]);
      if (key === "drop-snooze") return askCustomSnooze(id);
      if (key === "drop-settled") return void settleThreads([id]);
      if (home === "settled") unsettleThreads([id], { quiet: true });
      if (home === "snoozed") void snoozeThread(id, null);
      if (key === "drop-pin" || key === "drop-active") {
        setPinned([id], key === "drop-pin");
        return;
      }
      if (home === "settled" || home === "snoozed") return;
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
      const wasPinned = homes.get(id)?.key.startsWith("pinned");
      if (wasPinned !== (section.id === "pinned")) setPinned([id], section.id === "pinned");
    },
  });
  const projectDrag = useThreadDrag({
    list,
    rowAttribute: "data-project-id",
    handleSelector: "[data-project-handle]",
    homeOf: (key) => {
      const section = sections.find((s) => s.projects?.some((p) => p.key === key));
      const project = isProjectKey(key);
      const ids =
        section?.projects
          ?.filter((p) => project === isProjectKey(p.key) && !(mode === "projects" && p.key === "unassigned"))
          .flatMap((p) =>
            p.key === "unassigned"
              ? p.items.map((t) => `row:${t.id}`)
              : p.key === "loose-pinned"
                ? []
                : [p.key],
          ) ?? [];
      return { key: "projects", ids, fixed: !project && section?.id === "threads" && sort !== "manual" };
    },
    enabled: !searched,
    drop: (home, id, index) =>
      !isProjectKey(id)
        ? saveFolders(moveGroup(readFolders(), home.ids, id, index))
        : setSectionOrder(home.key, reorder(layout[home.key] ?? [], home.ids, id, index)),
  });
  return { orderRows, drag, projectDrag };
}
