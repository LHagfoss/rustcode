import { useEffect } from "react";
import { create } from "zustand";
import { projectName } from "../acp/types";
import { writeStorage } from "../lib/storage";
import { cleanProjectPath } from "../state/orchestration";
import { openKeyStorage, readQueueStorage, updateQueueStorage } from "../state/queueStorage";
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

const useSavedIcons = create<Record<string, ProjectIcon | null>>(() => ({}));
let database: ReturnType<typeof openKeyStorage> | undefined;
const iconDatabase = () => (database ??= openKeyStorage("rustcode-project-icons"));
const reads = new Map<string, Promise<void>>();

async function loadIcon(key: string) {
  if (!key || key in useSavedIcons.getState()) return;
  const pending = reads.get(key);
  if (pending) return pending;
  const read = iconDatabase().then(async (db) => {
    if (!db) return;
    const value = await readQueueStorage(db, key).catch(() => undefined);
    if (value !== undefined && !(key in useSavedIcons.getState()))
      useSavedIcons.setState({ [key]: validIcon(value as ProjectIcon | null) });
  });
  reads.set(key, read);
  return read;
}

export async function saveProjectIcon(key: string, icon: ProjectIcon | null) {
  const db = await iconDatabase();
  if (db && (await updateQueueStorage(db, key, () => icon))) {
    useSavedIcons.setState({ [key]: icon });
    writeStorage(key, null);
  } else if (db || !writeStorage(key, icon ? JSON.stringify(icon) : null)) return false;
  notifySidebarPrefs();
  return true;
}

export async function openIconEditor(project: IconProject) {
  const key = iconKey(project);
  await loadIcon(key);
  useIconEditor.setState({
    edit: {
      project,
      key,
      name: projectName(project.path),
      icon:
        key in useSavedIcons.getState()
          ? useSavedIcons.getState()[key]!
          : validIcon(readPref<ProjectIcon | null>(key, null)),
    },
  });
}

export function useProjectIcon(project?: IconProject) {
  const key = project ? iconKey(project) : "";
  useEffect(() => {
    void loadIcon(key);
  }, [key]);
  const saved = useSavedIcons((s) => s[key]);
  const [stored] = usePref<ProjectIcon | null>(key, null);
  const preview = useIconEditor((s) => (s.edit?.key === key ? s.edit.icon : undefined));
  return preview !== undefined ? preview : saved !== undefined ? saved : validIcon(stored);
}
