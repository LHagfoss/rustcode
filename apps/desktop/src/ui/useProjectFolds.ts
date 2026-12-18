import { useEffect, useRef } from "react";
import type { ProjectGroup } from "../state/sidebarGroups";

type View = { selected?: string | null; target?: string; keys: string[] };

function openProject(folded: string[], keys: string[], id: string) {
  const peers = new Set(keys);
  return [...folded.filter((key) => !peers.has(key)), ...keys.filter((key) => key !== id)];
}

export function projectFolds(last: View | null, { selected, target, keys }: View, folded: string[]) {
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

export function useProjectFolds(
  groups: ProjectGroup[] | undefined,
  selected: string | null | undefined,
  folded: string[],
  setFolded: (next: string[]) => void,
) {
  const previous = useRef<View | null>(null);
  const projects = groups?.filter((g) => g.key !== "unassigned") ?? [];
  const keys = projects.map((g) => `project:${g.key}`);
  const active = projects.find((g) => g.items.some((item) => item.id === selected));
  const target = active && `project:${active.key}`;
  useEffect(() => {
    const view = { selected, target, keys };
    const next = projectFolds(previous.current, view, folded);
    previous.current = keys.length ? view : null;
    if (next !== folded) setFolded(next);
  }, [selected, target, keys, folded, setFolded]);
  return (id: string, shift: boolean) => {
    if (!folded.includes(id)) setFolded([...folded, id]);
    else if (shift || !keys.includes(id)) setFolded(folded.filter((key) => key !== id));
    else setFolded(openProject(folded, keys, id));
  };
}
