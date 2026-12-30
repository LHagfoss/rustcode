import { markRestored } from "../state/folderShelves";
import type { ProjectGroup } from "../state/sidebarGroups";
import { reorder, type SidebarOrder } from "../state/sidebarOrder";
import { useSidebarSort } from "../state/sidebarPrefs";
import { setPinned, setSectionOrder, snoozeThread, unsettleThreads, useApp } from "../state/store";
import {
  dropInGroup,
  fileThreads,
  folderOrderKey,
  moveGroup,
  readFolders,
  saveFolders,
  useInlineGroups,
} from "../state/threadFolders";
import { requestSettle } from "../state/threadStatus";
import { openGroupEditor } from "./FolderControls";
import { type DragHome, useThreadDrag } from "./sidebarDrag";

export function useFolderDrag(
  list: React.RefObject<HTMLElement | null>,
  homes: Map<string, DragHome>,
  sections: { id: string; projects?: ProjectGroup[] }[],
  layout: SidebarOrder,
  picked: ReadonlySet<string>,
  showEmpty: boolean,
) {
  const [sort] = useSidebarSort();
  const inline = useInlineGroups();

  function orderRows(key: string, ids: string[]) {
    const folder = folderOrderKey(key);
    if (folder) saveFolders(fileThreads(readFolders(), folder, ids, 0, []));
    else setSectionOrder(key === "pinned:loose-pinned" ? "pinned" : key, ids);
  }
  function selection(id: string) {
    return picked.has(id) && picked.size > 1 ? [...homes.keys()].filter((x) => picked.has(x)) : [id];
  }
  function restore(ids: string[]) {
    const back = ids.filter((id) => ["settled", "snoozed"].includes(homes.get(id)?.key ?? ""));
    if (!back.length) return;
    markRestored(back);
    for (const id of back) {
      if (useApp.getState().snoozed[id]) void snoozeThread(id, null);
    }
    unsettleThreads(back, { quiet: true });
  }
  function position(key: string, visible: readonly string[], ids: string[], index: number) {
    const order = layout[key] ?? [];
    const remaining = visible.filter((x) => !ids.includes(x));
    const at = visible.slice(0, index).filter((x) => !ids.includes(x)).length;
    const first = ids[0];
    if (!first) return;
    const next = reorder(
      order.filter((x) => !ids.includes(x)),
      remaining,
      first,
      at,
    );
    next.splice(next.indexOf(first), 1, ...ids);
    setSectionOrder(key, next);
  }
  function dropInto(id: string, key: string, index: number) {
    if (!homes.has(id)) return;
    if (key.startsWith("drop-pair:")) {
      const target = key.slice("drop-pair:".length);
      if (homes.has(target)) openGroupEditor([target, ...selection(id).filter((x) => x !== target)]);
      return;
    }
    const section = sections.find((s) => s.projects?.some((p) => p.key === key));
    const group = section?.projects?.find((p) => p.key === key);
    const resident = new Set(group?.items.map((t) => t.id));
    const ids = selection(id).filter((x) => !resident.has(x));
    if (key === "drop-settled") return requestSettle(ids);
    restore(ids);
    if (key === "drop-loose-space") return saveFolders(fileThreads(readFolders(), "unassigned", ids));
    const pin = key === "drop-pin" || key === "pinned" || section?.id === "pinned";
    const pins = useApp.getState().pinned;
    const changed = ids.filter((x) => pins.includes(x) !== pin);
    if (group) {
      const visible = group.items.map((t) => t.id);
      if (key === "loose-pinned") {
        saveFolders(fileThreads(readFolders(), "unassigned", ids));
        position("pinned", visible, ids, index);
      } else saveFolders(dropInGroup(readFolders(), key, ids, visible, index));
    } else if (key === "pinned" || (key === "threads" && sort === "manual")) {
      position(
        key,
        [...homes].filter(([, h]) => h.key === key).map(([row]) => row),
        ids,
        index,
      );
    }
    if (changed.length) setPinned(changed, pin);
  }
  const drag = useThreadDrag({
    list,
    homeOf: (id) => homes.get(id),
    canPair: (from, to) => {
      const home = homes.get(from)?.key;
      return (
        inline &&
        home === homes.get(to)?.key &&
        (home === "threads" ||
          home === "threads:unassigned" ||
          home === "pinned" ||
          home === "pinned:loose-pinned") &&
        !(picked.has(from) && picked.has(to))
      );
    },
    drop: (home, id, index) => {
      const folder = folderOrderKey(home.key);
      orderRows(home.key, reorder(folder ? home.ids : (layout[home.key] ?? []), home.ids, id, index));
    },
    dropInto,
  });
  const projectDrag = useThreadDrag({
    list,
    rowAttribute: "data-project-id",
    handleSelector: "[data-project-handle]",
    homeOf: (key) => {
      const section = sections.find((s) => s.projects?.some((p) => p.key === key));
      const ids =
        section?.projects
          ?.filter(
            (p) =>
              p.key !== "unassigned" &&
              p.key !== "loose-pinned" &&
              (section.id !== "threads" || showEmpty || p.items.length),
          )
          .map((p) => p.key) ?? [];
      return { key: "projects", ids };
    },
    drop: (home, id, index) => saveFolders(moveGroup(readFolders(), home.ids, id, index)),
  });
  return { orderRows, drag, projectDrag };
}
