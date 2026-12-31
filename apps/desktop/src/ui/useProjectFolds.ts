import { useEffect, useRef } from "react";
import type { ProjectGroup } from "../state/sidebarGroups";
import type { Folder } from "../state/threadFolders";

type View = { selected?: string | null; target?: string; loose?: boolean; keys: string[] };

function openProject(folded: string[], keys: string[], id: string) {
  const peers = new Set(keys);
  return [...folded.filter((key) => !peers.has(key)), ...keys.filter((key) => key !== id)];
}

export function projectFolds(last: View | null, { selected, target, loose, keys }: View, folded: string[]) {
  if (loose && (!last?.loose || last.selected !== selected) && keys.some((key) => !folded.includes(key)))
    return [...new Set([...folded, ...keys])];
  if (
    target &&
    (last?.selected !== selected || last?.target !== target) &&
    (folded.includes(target) || !last?.keys.includes(target))
  ) {
    return openProject(folded, keys, target);
  }
  const expanded = keys.filter((k) => !folded.includes(k));
  if (expanded.length < 2) return folded;
  const keep = expanded.find((k) => last?.keys.includes(k)) ?? expanded[0];
  const added = expanded.filter((k) => k !== keep && !last?.keys.includes(k));
  return added.length ? [...folded, ...added] : folded;
}

export function foldKey(group: ProjectGroup) {
  return group.parked ? `project:${group.parked}:${group.key}` : `project:${group.key}`;
}

export function groupExpanded(group: ProjectGroup, folded: string[]) {
  return !!group.single || folded.includes(foldKey(group)) === !!group.parked;
}

export function groupRows(group: ProjectGroup, keep?: string | null) {
  return group.items.filter((t) => t.id === group.mainId || t.id === keep);
}

export function useProjectFolds(
  inline: boolean,
  folders: Folder[],
  groups: ProjectGroup[] | undefined,
  selected: string | null | undefined,
  folded: string[],
  setFolded: (next: string[] | ((prev: string[]) => string[])) => void,
) {
  const previous = useRef<View | null>(null);
  const previousGroups = useRef({ folders, groups });
  const projects =
    groups?.filter((g) => !g.parked && g.key !== "unassigned" && g.key !== "loose-pinned") ?? [];
  const keys = projects.map((g) => `project:${g.key}`);
  const active = projects.find((g) => g.items.some((item) => item.id === selected));
  const loose = groups?.some(
    (g) =>
      (g.key === "unassigned" || g.key === "loose-pinned") && g.items.some((item) => item.id === selected),
  );
  const target = active && `project:${active.key}`;
  useEffect(() => {
    const view = { selected, target, loose, keys };
    const { folders: lastFolders, groups: lastGroups } = previousGroups.current;
    previousGroups.current = { folders, groups };
    let next = inline ? folded : projectFolds(previous.current, view, folded);
    if (lastFolders !== folders && lastGroups && groups) {
      const homes = new Map(lastGroups.flatMap((g) => g.items.map((item) => [item.id, g.key] as const)));
      const moved = projects.find(
        (g) =>
          folded.includes(`project:${g.key}`) &&
          g.items.some((item) => homes.has(item.id) && homes.get(item.id) !== g.key),
      );
      if (moved) {
        if (inline) {
          setFolded(folded.filter((k) => k !== foldKey(moved)));
          return;
        }
        const sources = new Set(moved.items.map((item) => homes.get(item.id)));
        sources.delete(moved.key);
        const peers = projects
          .filter((g) => !g.items.length || !sources.has(g.key))
          .map((g) => `project:${g.key}`);
        next = openProject(folded, peers, `project:${moved.key}`);
      }
    }
    previous.current = keys.length ? view : null;
    if (next !== folded) setFolded(next);
  }, [inline, selected, target, loose, keys, folded, setFolded, groups, folders, projects]);
  return (id: string, shift: boolean) => {
    setFolded((prev) => {
      const current = Array.isArray(prev) ? prev : [];
      if (!current.includes(id)) return [...current, id];
      if (inline || shift || !keys.includes(id)) return current.filter((key) => key !== id);
      return openProject(current, keys, id);
    });
  };
}
