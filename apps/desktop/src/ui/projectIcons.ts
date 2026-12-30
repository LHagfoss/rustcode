import { useEffect } from "react";
import { create } from "zustand";
import { projectName } from "../acp/types";
import { writeStorage } from "../lib/storage";
import { cleanProjectPath } from "../state/orchestration";
import { recordProjectIcon } from "../state/projectAppearance";
import { listStorageKeys, openKeyStorage, readQueueStorage, updateQueueStorage } from "../state/queueStorage";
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

const iconPrefix = "rustcode.sidebar.projectIcon.";

export function iconKey({ path, host }: IconProject) {
  return iconPrefix + JSON.stringify([host || "", cleanProjectPath(path)]);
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
function iconDatabase() {
  if (!database) {
    database = openKeyStorage("rustcode-project-icons");
    void database.then(async (db) => {
      if (!db) return;
      const keys = await listStorageKeys(db).catch(() => []);
      for (const key of keys) {
        if (typeof key === "string" && key.startsWith(iconPrefix)) void loadIcon(key);
      }
    });
  }
  return database;
}
const reads = new Map<string, Promise<void>>();

async function loadIcon(key: string) {
  if (!key || key in useSavedIcons.getState()) return;
  const pending = reads.get(key);
  if (pending) return pending;
  const read = iconDatabase().then(async (db) => {
    if (!db) return;
    const value = await readQueueStorage(db, key).catch(() => undefined);
    if (value !== undefined && !(key in useSavedIcons.getState())) {
      const icon = validIcon(value as ProjectIcon | null);
      useSavedIcons.setState({ [key]: icon });
      if (icon || value === null) publishIcon(key, icon);
    }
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
  publishIcon(key, icon);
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

function publishIcon(key: string, icon: ProjectIcon | null) {
  let parts: unknown;
  try {
    parts = JSON.parse(key.slice(iconPrefix.length));
  } catch {
    return;
  }
  if (!Array.isArray(parts) || parts.length !== 2) return;
  const [host, path] = parts;
  if (typeof host !== "string" || typeof path !== "string") return;
  recordProjectIcon(host, path, !icon ? "" : "image" in icon ? icon.image : `${icon.symbol}:${icon.color}`);
}

export function useProjectIcon(project?: IconProject) {
  const key = project ? iconKey(project) : "";
  useEffect(() => {
    void loadIcon(key);
  }, [key]);
  const saved = useSavedIcons((s) => s[key]);
  const [stored] = usePref<ProjectIcon | null>(key, null);
  const preview = useIconEditor((s) => (s.edit?.key === key ? s.edit.icon : undefined));
  const persisted = saved !== undefined ? saved : validIcon(stored);
  useEffect(() => {
    if (key && saved === undefined && persisted) publishIcon(key, persisted);
  }, [key, saved, persisted]);
  return preview !== undefined ? preview : persisted;
}
