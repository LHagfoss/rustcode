import { create } from "zustand";
import { projectName } from "../acp/types";
import { writeStorage } from "../lib/storage";
import { cleanProjectPath } from "../state/orchestration";
import { notifySidebarPrefs, readPref, usePref } from "../state/sidebarPrefs";
import type { symbols } from "./ProjectSymbol";

export const colors = {
  Gray: "var(--rc-text-muted)",
  Red: "var(--rc-danger)",
  Amber: "var(--rc-warning)",
  Green: "var(--rc-success)",
  Blue: "var(--rc-accent)",
  Violet: "var(--rc-chart-violet)",
  Pink: "var(--rc-effort-peak)",
};
export type ProjectIcon = { image: string } | { symbol: keyof typeof symbols; color: keyof typeof colors };
export type IconProject = { path: string; host?: string };

export function iconKey({ path, host }: IconProject) {
  return `rustcode.sidebar.projectIcon.${JSON.stringify([host || "", cleanProjectPath(path)])}`;
}

export function folderIconProject(
  defaultCwd: string | undefined,
  items: readonly { cwd: string; host?: string; worktree?: { repo?: string }; workspaceUnknown?: boolean }[],
): IconProject | undefined {
  if (defaultCwd) return { path: defaultCwd };
  let project: IconProject | undefined;
  for (const item of items) {
    const path = item.worktree?.repo || item.cwd;
    if (!path || item.workspaceUnknown) return;
    const next = { path, host: item.host };
    if (project && iconKey(project) !== iconKey(next)) return;
    project = next;
  }
  return project;
}

export function validIcon(value: ProjectIcon | null): ProjectIcon | null {
  if (!value || typeof value !== "object") return null;
  if ("image" in value)
    return typeof value.image === "string" && value.image.startsWith("data:image/png;base64,") ? value : null;
  return typeof value.symbol === "string" &&
    typeof value.color === "string" &&
    Object.hasOwn(colors, value.color)
    ? value
    : null;
}

type Edit = { project: IconProject; key: string; name: string; icon: ProjectIcon | null };
export const useIconEditor = create<{ edit: Edit | null }>(() => ({ edit: null }));

export function openIconEditor(project: IconProject) {
  const key = iconKey(project);
  useIconEditor.setState({
    edit: {
      project,
      key,
      name: projectName(project.path),
      icon: validIcon(readPref<ProjectIcon | null>(key, null)),
    },
  });
}

export function useProjectIcon(project?: IconProject) {
  const key = project ? iconKey(project) : "";
  const [stored] = usePref<ProjectIcon | null>(key, null);
  const preview = useIconEditor((s) => (s.edit?.key === key ? s.edit.icon : undefined));
  return preview === undefined ? validIcon(stored) : preview;
}

export function saveProjectIcon(key: string, icon: ProjectIcon | null) {
  if (!writeStorage(key, icon ? JSON.stringify(icon) : null)) return false;
  notifySidebarPrefs();
  return true;
}
