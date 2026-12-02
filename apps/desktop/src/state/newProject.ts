import { create } from "zustand";
import { plainPath, projectName, type SessionSummary } from "../acp/types";
import { readStorage, writeStorage } from "../lib/storage";
import { createProjectOnHost, folderNameProblem } from "./machineFolders";
import { registerProject } from "./projectBook";
import { isDataFolder, isRootFolder, projectsOn } from "./projects";
import { startNewThread, toast, useApp } from "./store";
import { LOCAL_HOST, splitThreadKey } from "./threadKeys";

export const NEW_PROJECT_PARENT_KEY = "rustcode.newProjectParent";

export interface NewProjectRequest {
  /** Target machine id, or `LOCAL_HOST` for this computer. */
  host: string;
  /** Optional pre-selected parent folder. */
  parent?: string;
}

interface NewProjectDialogState {
  request: NewProjectRequest | null;
  nonce: number;
}

/** Open state for the New project dialog, reachable from ⌘K, the project picker and shortcuts. */
export const useNewProjectDialog = create<NewProjectDialogState>(() => ({
  request: null,
  nonce: 0,
}));

/** Open the New project dialog for `host`, defaulting to the active thread's or composer's machine. */
export function openNewProject(options?: { host?: string; parent?: string }): void {
  const s = useApp.getState();
  const selectedHost = s.selectedId ? splitThreadKey(s.selectedId).host : s.newThreadHost;
  const host = options?.host ?? selectedHost ?? LOCAL_HOST;
  useApp.setState({ switcherOpen: false });
  useNewProjectDialog.setState((state) => ({
    request: { host, parent: options?.parent },
    nonce: state.nonce + 1,
  }));
}

/** Close the New project dialog. */
export function closeNewProject(): void {
  useNewProjectDialog.setState({ request: null });
}

function readParentMap(): Record<string, string> {
  try {
    const raw = readStorage(NEW_PROJECT_PARENT_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [host, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) out[host] = value.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/** Last parent folder used when creating a project on `host`. */
export function rememberedProjectParent(host: string): string | null {
  return readParentMap()[host] ?? null;
}

/** Remember the parent folder last used when creating a project on `host`. */
export function rememberProjectParent(host: string, parent: string): void {
  const cleaned = parent.trim();
  if (!cleaned) return;
  const map = readParentMap();
  map[host] = cleaned;
  writeStorage(NEW_PROJECT_PARENT_KEY, JSON.stringify(map));
}

/** Parent directory of an absolute path, or `null` when it is root, empty or `~`. */
export function parentOfPath(raw: string): string | null {
  const path = plainPath(raw).trim();
  if (!path || path === "~" || isRootFolder(path)) return null;
  const usesBackslash = path.includes("\\") && !path.includes("/");
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed || isRootFolder(trimmed)) return null;
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (index < 0) return null;
  if (index === 0) return "/";
  const parent = trimmed.slice(0, index);
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}${usesBackslash ? "\\" : "/"}`;
  return parent;
}

function usableParent(path: string | null | undefined): string | null {
  if (!path) return null;
  const cleaned = plainPath(path).trim();
  if (!cleaned || cleaned === "~" || isRootFolder(cleaned) || isDataFolder(cleaned)) return null;
  return cleaned;
}

/** Pick the best initial parent folder for creating a new project on `host`. */
export function defaultProjectParent(input: {
  host: string;
  currentCwd?: string;
  defaultCwd?: string;
  sessions: readonly SessionSummary[];
  registeredPaths?: readonly string[];
  remembered?: string | null;
}): string {
  const saved = usableParent(input.remembered);
  if (saved) return saved;

  const current = usableParent(input.currentCwd);
  if (current) {
    const worktreeRepo = input.sessions.find(
      (session) =>
        (session.host ?? LOCAL_HOST) === input.host &&
        session.worktree?.path &&
        plainPath(session.worktree.path) === current,
    )?.worktree?.repo;
    const base = usableParent(worktreeRepo) ?? current;
    const parent = usableParent(parentOfPath(base));
    if (parent) return parent;
  }

  const projectPaths = [
    ...projectsOn(input.sessions, input.host).map((project) => project.path),
    ...(input.host === LOCAL_HOST ? (input.registeredPaths ?? []) : []),
  ];
  const counts = new Map<string, number>();
  for (const projectPath of projectPaths) {
    const parent = usableParent(parentOfPath(projectPath));
    if (!parent) continue;
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let bestParent = "";
  let bestCount = 0;
  for (const [parent, count] of counts) {
    if (count > bestCount) {
      bestParent = parent;
      bestCount = count;
    }
  }
  if (bestParent) return bestParent;

  if (input.host === LOCAL_HOST) {
    const def = usableParent(input.defaultCwd);
    if (def) return usableParent(parentOfPath(def)) ?? def;
  }

  return "";
}

/** Expand a leading `~` using `home` when available and strip redundant trailing slashes. */
export function resolveParentInput(raw: string, home: string | null): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let expanded = trimmed;
  if (home) {
    const cleanHome = home.replace(/[\\/]+$/, "");
    if (trimmed === "~") expanded = cleanHome;
    else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      expanded = `${cleanHome}${trimmed.slice(1)}`;
    }
  }
  if (/^(?:[A-Za-z]:)?[\\/]+$/.test(expanded)) {
    return /^[A-Za-z]:/.test(expanded) ? `${expanded.slice(0, 2)}${expanded[2] ?? "\\"}` : "/";
  }
  return expanded.replace(/[\\/]+$/, "");
}

/** Why `raw` cannot be used as a parent folder yet, or `null` when it is ready. */
export function locationProblem(raw: string, home: string | null): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "Choose a location";
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return home ? null : "Enter a full path or choose a folder";
  }
  const resolved = resolveParentInput(trimmed, home);
  if (!/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(resolved)) {
    return "Enter an absolute folder path";
  }
  return null;
}

/** Create the project folder on `host`, register it when local, remember the parent, and start a new thread there. */
export async function createAndOpenProject(input: {
  host: string;
  machine: string;
  parent: string;
  name: string;
  initGit: boolean;
}): Promise<{ path: string; created: boolean; initialized: boolean }> {
  const nameError = folderNameProblem(input.name);
  if (nameError) throw new Error(nameError);
  const locError = locationProblem(input.parent, null);
  if (locError) throw new Error(locError);
  const parent = resolveParentInput(input.parent, null);
  const result = await createProjectOnHost(input.host, input.machine, parent, input.name, input.initGit);
  rememberProjectParent(input.host, parent);
  if (input.host === LOCAL_HOST) registerProject(result.path);
  startNewThread(result.path, input.host || undefined);
  const label = projectName(result.path);
  const where = input.host ? ` on ${input.machine}` : "";
  toast(result.created ? `Created ${label}${where}` : `Opened existing folder ${label}${where}`, "success");
  return result;
}
