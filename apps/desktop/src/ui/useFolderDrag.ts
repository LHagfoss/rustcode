import type { SessionSummary } from "../acp/types";
import { type ProjectGroup, projectDrop, sidebarProjects } from "../state/sidebarGroups";
import { reorder, type SidebarOrder } from "../state/sidebarOrder";
import { moveThread, moveThreadToMachine, setSectionOrder } from "../state/store";
import { type Folder, fileThreads, readFolders, saveFolders } from "../state/threadFolders";
import { type DragHome, useThreadDrag } from "./sidebarDrag";
export function useFolderDrag(
  list: React.RefObject<HTMLElement | null>,
  homes: Map<string, DragHome>,
  searched: boolean,
  sections: { projects?: ProjectGroup[] }[],
  byId: Map<string, SessionSummary>,
  sessions: SessionSummary[],
  filtered: SessionSummary[],
  custom: boolean,
  folders: Folder[],
  layout: SidebarOrder,
) {
  function orderRows(key: string, ids: string[]) {
    if (custom && key.startsWith("threads:")) saveFolders(fileThreads(readFolders(), key.slice(8), ids));
    else setSectionOrder(key, ids);
  }
  const drag = useThreadDrag({
    list,
    homeOf: (id) => homes.get(id),
    enabled: !searched,
    drop: (home, id, index) =>
      orderRows(home.key, reorder(custom ? home.ids : (layout[home.key] ?? []), home.ids, id, index)),
    dropInto: (id, key) => {
      const thread = byId.get(id);
      if (!thread) return;
      if (custom && folders.some((folder) => folder.key === key)) {
        saveFolders(fileThreads(readFolders(), key, [id]));
        return;
      }
      const group =
        sections.flatMap((section) => section.projects ?? []).find((p) => p.key === key) ??
        sidebarProjects(filtered).find((p) => p.key === key);
      if (!group) return;
      const move = projectDrop(group, thread, sessions);
      if (move.kind === "move") void moveThread(id, move.path);
      else if (move.kind === "moveMachine") void moveThreadToMachine(id, move.host, { cwd: move.path });
    },
  });
  const projectIds = sections.flatMap((section) => section.projects?.map((p) => p.key) ?? []);
  const projectDrag = useThreadDrag({
    list,
    rowAttribute: "data-project-id",
    handleSelector: "[data-project-handle]",
    homeOf: () => ({ key: "projects", ids: projectIds }),
    enabled: true,
    drop: (home, id, index) =>
      custom
        ? saveFolders(reorder(home.ids, home.ids, id, index).map((k) => folders.find((f) => f.key === k)!))
        : setSectionOrder(home.key, reorder(layout[home.key] ?? [], home.ids, id, index)),
  });
  return { orderRows, drag, projectDrag };
}
