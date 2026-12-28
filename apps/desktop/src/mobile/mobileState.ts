import { type Harness, projectName, type SessionSummary } from "../acp/types";
import type { ThreadStatus } from "../acp/v2";
import type { CachedPlan } from "../state/appState";
import type { InboxItem } from "../state/inbox";
import { byProjectName, hostOf, type ProjectGroup, sidebarProjects } from "../state/sidebarGroups";
import { type Folder, folderGroups, projectFoldersForThreads } from "../state/threadFolders";
import { LOCAL_HOST } from "../state/threadKeys";

export const ALL_MACHINES = "__all__";

export interface MobileMachineOption {
  id: string;
  label: string;
  online: boolean;
  threadCount: number;
  isLocal: boolean;
}

export interface MobileSessionBuckets {
  pinned: SessionSummary[];
  projects: ProjectGroup[];
  settled: SessionSummary[];
  totalVisible: number;
}

export interface MobileProjectOption {
  path: string;
  name: string;
  threadCount: number;
}

/** Sort sessions newest-first by updatedAt, breaking ties by id. */
function byNewest(a: SessionSummary, b: SessionSummary): number {
  const diff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  if (diff !== 0) return diff;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Return true when a session matches the user's search query on title, project, branch, or machine. */
function matchesSearch(
  session: SessionSummary,
  query: string,
  machineNames: Readonly<Record<string, string>>,
): boolean {
  if (!query) return true;
  const needle = query.toLowerCase();
  const title = (session.title ?? "").toLowerCase();
  const folder = (session.worktree?.repo || session.cwd || "").toLowerCase();
  const branch = (session.worktree?.branch ?? "").toLowerCase();
  const host = hostOf(session);
  const machine = (host === LOCAL_HOST ? "this computer" : (machineNames[host] ?? host)).toLowerCase();
  return (
    title.includes(needle) || folder.includes(needle) || branch.includes(needle) || machine.includes(needle)
  );
}

/** Partition visible sessions into pinned, active project groups, and settled threads for mobile. */
export function partitionMobileSessions(input: {
  folders?: Folder[];
  sessions: readonly SessionSummary[];
  pinnedIds: readonly string[];
  archivedOnly?: boolean;
  archived: Readonly<Record<string, number>>;
  machineFilter: string;
  query: string;
  machineNames: Readonly<Record<string, string>>;
  statusFor: (id: string) => ThreadStatus;
}): MobileSessionBuckets {
  const pinnedSet = new Set(input.pinnedIds);
  const query = input.query.trim();
  const filtered = input.sessions.filter((session) => {
    if (!!input.archived[session.id] !== !!input.archivedOnly) return false;
    if (input.machineFilter !== ALL_MACHINES && hostOf(session) !== input.machineFilter) return false;
    return matchesSearch(session, query, input.machineNames);
  });

  const pinned: SessionSummary[] = [];
  const active: SessionSummary[] = [];
  const settled: SessionSummary[] = [];

  for (const session of filtered) {
    const status = input.statusFor(session.id);
    if (status === "done") {
      settled.push(session);
    } else if (pinnedSet.has(session.id)) {
      pinned.push(session);
    } else {
      active.push(session);
    }
  }

  pinned.sort(byNewest);
  settled.sort(byNewest);

  const filed = input.folders?.some((f) => f.key !== "unassigned")
    ? folderGroups(projectFoldersForThreads(input.folders, active), active)
    : [];
  const rest = filed.pop()?.items ?? active;
  const projects = [
    ...filed.filter((group) => group.items.length),
    ...byProjectName(sidebarProjects(rest)).map((group) => ({
      ...group,
      items: [...group.items].sort(byNewest),
    })),
  ];

  return {
    pinned,
    projects,
    settled,
    totalVisible: filtered.length,
  };
}

export function inboxThreadCount(items: readonly Pick<InboxItem, "threadId">[]): number {
  return new Set(items.map((item) => item.threadId)).size;
}

/** Pick the top urgent inbox item belonging to another thread so the mobile banner can surface it. */
export function crossThreadAttention(
  items: readonly InboxItem[],
  activeThreadId: string | null,
): InboxItem | null {
  for (const item of items) {
    if (item.threadId !== activeThreadId) return item;
  }
  return null;
}

/** Build selectable machine filter options including All machines, the local hub/host, and paired peers. */
export function buildMobileMachineOptions(input: {
  sessions: readonly SessionSummary[];
  archived: Readonly<Record<string, number>>;
  machineNames: Readonly<Record<string, string>>;
  connectedHosts: readonly string[];
  localLabel?: string;
}): MobileMachineOption[] {
  const counts = new Map<string, number>();
  let total = 0;
  for (const session of input.sessions) {
    if (input.archived[session.id]) continue;
    const host = hostOf(session);
    counts.set(host, (counts.get(host) ?? 0) + 1);
    total += 1;
  }

  const connected = new Set(input.connectedHosts);
  const remoteIds = new Set<string>([
    ...Object.keys(input.machineNames),
    ...input.connectedHosts,
    ...[...counts.keys()].filter((host) => host !== LOCAL_HOST),
  ]);
  remoteIds.delete(LOCAL_HOST);

  const peers: MobileMachineOption[] = [...remoteIds]
    .map((id) => ({
      id,
      label: input.machineNames[id] ?? id,
      online: connected.has(id),
      threadCount: counts.get(id) ?? 0,
      isLocal: false,
    }))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.label.localeCompare(b.label));

  const local: MobileMachineOption = {
    id: LOCAL_HOST,
    label: input.localLabel ?? "This computer",
    online: true,
    threadCount: counts.get(LOCAL_HOST) ?? 0,
    isLocal: true,
  };

  if (peers.length === 0) {
    return [local];
  }

  return [
    {
      id: ALL_MACHINES,
      label: "All machines",
      online: true,
      threadCount: total,
      isLocal: false,
    },
    local,
    ...peers,
  ];
}

/** Deduplicate project folders known on a target machine host for the New Thread sheet. */
export function projectOptionsForHost(input: {
  sessions: readonly SessionSummary[];
  host: string;
  defaultCwd: string;
}): MobileProjectOption[] {
  const byPath = new Map<string, MobileProjectOption>();
  for (const session of input.sessions) {
    if (hostOf(session) !== input.host) continue;
    const folder = session.worktree?.repo || session.cwd;
    if (!folder) continue;
    const existing = byPath.get(folder);
    if (existing) {
      existing.threadCount += 1;
    } else {
      byPath.set(folder, {
        path: folder,
        name: projectName(folder),
        threadCount: 1,
      });
    }
  }
  if (input.host === LOCAL_HOST && input.defaultCwd && !byPath.has(input.defaultCwd)) {
    byPath.set(input.defaultCwd, {
      path: input.defaultCwd,
      name: projectName(input.defaultCwd),
      threadCount: 0,
    });
  }
  return [...byPath.values()].sort((a, b) => b.threadCount - a.threadCount || a.name.localeCompare(b.name));
}

/** Short human-readable label for a thread's status chip. */
export function mobileStatusLabel(status: ThreadStatus): string {
  switch (status) {
    case "running":
      return "Working";
    case "needs_input":
      return "Needs you";
    case "review":
      return "Review";
    case "done":
      return "Settled";
    case "stalled":
      return "Stalled";
    default:
      return "Idle";
  }
}

const HARNESS_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  claude: "Claude Code",
  "claude-code": "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  pi: "Pi",
  rustcode: "RustCode",
};

/** Human-readable provider/harness display name for a cached plan usage entry. */
export function mobilePlanUsageLabel(
  key: string,
  plan: Pick<CachedPlan, "name" | "harness" | "source" | "account">,
  harnesses?: readonly Pick<Harness, "id" | "name">[],
): string {
  const harnessId = plan.harness ?? plan.source ?? key.split("#")[0] ?? key;
  const fromHarnesses = harnesses?.find((h) => h.id === harnessId)?.name;
  const rawName = plan.name?.trim();
  const base =
    (rawName && HARNESS_DISPLAY_NAMES[rawName.toLowerCase()]) ||
    rawName ||
    fromHarnesses ||
    HARNESS_DISPLAY_NAMES[harnessId.toLowerCase()] ||
    harnessId;
  return plan.account ? `${base} (${plan.account})` : base;
}
