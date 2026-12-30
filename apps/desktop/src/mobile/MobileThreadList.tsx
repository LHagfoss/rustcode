import { useMemo, useState } from "react";
import type { SessionSummary } from "../acp/types";
import type { ThreadStatus } from "../acp/v2";
import { useClock } from "../lib/useNow";
import { sessionsListed } from "../state/engine";
import type { InboxItem, InboxKind } from "../state/inbox";
import { hostOf } from "../state/sidebarGroups";
import { useShownThreads } from "../state/sidebarHidden";
import { refreshSessions, statusOf, useApp } from "../state/store";
import { relativeAge } from "../state/thread";
import { useFolders } from "../state/threadFolders";
import { LOCAL_HOST } from "../state/threadKeys";
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  GitBranch,
  Hand,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Settings,
  X,
} from "../ui/icons";
import { MoreHorizontal } from "../ui/iconsExtra";
import { ProjectMark } from "../ui/ProjectMark";
import { cx, Pill, Skeleton, Spinner } from "../ui/primitives";
import {
  ALL_MACHINES,
  inboxThreadCount,
  type MobileMachineOption,
  partitionMobileSessions,
} from "./mobileState";

const attentionLabels: Record<InboxKind, string> = {
  approval: "Approval",
  question: "Input",
  failed: "Retry",
  delegate: "Input",
};

function StatusDot({ status, failed }: { status: ThreadStatus; failed: boolean }) {
  if (status === "running") {
    return <Spinner size={12} className="text-accent" />;
  }
  if (status === "needs_input") {
    return <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />;
  }
  if (failed || status === "stalled") {
    return <span aria-hidden className="size-2 shrink-0 rounded-full bg-danger" />;
  }
  if (status === "review") {
    return <span aria-hidden className="size-2 shrink-0 rounded-full bg-accent" />;
  }
  if (status === "done") {
    return <CircleCheck size={12} className="shrink-0 text-fg-faint" />;
  }
  return <span aria-hidden className="size-2 shrink-0 rounded-full bg-fill-strong" />;
}

function ThreadRow({
  session,
  status,
  failed,
  attention,
  pinned,
  showMachine,
  machineLabel,
  now,
  onOpen,
  onActions,
}: {
  session: SessionSummary;
  status: ThreadStatus;
  failed: boolean;
  attention?: ReadonlySet<string>;
  pinned: boolean;
  showMachine: boolean;
  machineLabel?: string;
  now: number;
  onOpen: () => void;
  onActions: () => void;
}) {
  const title = session.title?.trim() || "Untitled thread";
  const age = session.updatedAt ? relativeAge(session.updatedAt, now) : "";
  const branch = session.worktree?.branch;

  return (
    <div className="rc-m-row flex min-h-14 items-center gap-2 rounded-xl px-3 py-2">
      <button
        type="button"
        onClick={onOpen}
        className="rc-m-tap flex min-w-0 flex-1 items-start gap-3 text-left"
      >
        <span className="mt-1.5 flex w-4 shrink-0 items-center justify-center">
          <StatusDot status={status} failed={failed} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-center gap-1.5">
            <span
              className={cx(
                "truncate text-body",
                status === "done" ? "text-fg-muted" : "font-medium text-fg",
              )}
            >
              {title}
            </span>
            {pinned && <Pin size={10} className="shrink-0 text-fg-faint" />}
          </span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-fg-faint">
            {attention && <span className="font-medium text-fg">{[...attention].join(" · ")}</span>}
            {age && <span className="tabular">{age}</span>}
            {showMachine && machineLabel && <span className="truncate">{machineLabel}</span>}
            {branch && (
              <span className="inline-flex max-w-[160px] items-center gap-1 truncate">
                <GitBranch size={10} className="shrink-0" />
                <span className="truncate">{branch}</span>
              </span>
            )}
          </span>
        </span>
      </button>
      <button
        type="button"
        aria-label={`Actions for ${title}`}
        onClick={onActions}
        className="rc-m-tap flex size-9 shrink-0 items-center justify-center rounded-full text-fg-faint active:bg-fill-strong active:text-fg"
      >
        <MoreHorizontal size={16} />
      </button>
    </div>
  );
}

/** Touch-first home screen listing fleet threads grouped by project, pins, and needs-you attention. */
export function MobileThreadList({
  machineFilter,
  machines,
  inboxItems,
  onOpenMachineSheet,
  onOpenSettings,
  onOpenInbox,
  onOpenNewThread,
  onOpenThread,
  onThreadActions,
}: {
  machineFilter: string;
  machines: MobileMachineOption[];
  inboxItems: readonly InboxItem[];
  onOpenMachineSheet: () => void;
  onOpenSettings: () => void;
  onOpenInbox: () => void;
  onOpenNewThread: (projectPath?: string) => void;
  onOpenThread: (id: string) => void;
  onThreadActions: (session: SessionSummary) => void;
}) {
  const listedSessions = useApp((s) => s.sessions);
  const shownSessions = useShownThreads(listedSessions);
  const sessions = machineFilter === ALL_MACHINES ? shownSessions : listedSessions;
  const pinnedIds = useApp((s) => s.pinned);
  const archived = useApp((s) => s.archived);
  const failedMap = useApp((s) => s.failed);
  const machineNames = useApp((s) => s.machineNames);
  const enginePhase = useApp((s) => s.engine.phase);
  const listed = useApp((s) => sessionsListed(s.engine));
  const threads = useApp((s) => s.threads);
  const engineRunning = useApp((s) => s.engineRunning);
  const statusMarks = useApp((s) => s.statusMarks);

  const waitingThreads = inboxThreadCount(inboxItems);
  const attentionByThread = useMemo(() => {
    const labels = new Map<string, Set<string>>();
    for (const item of inboxItems) {
      const row = labels.get(item.threadId) ?? new Set<string>();
      row.add(attentionLabels[item.kind]);
      labels.set(item.threadId, row);
    }
    return labels;
  }, [inboxItems]);
  const now = useClock(30_000);
  const [showArchive, setShowArchive] = useState(false);
  const hasArchive = sessions.some((s) => archived[s.id]);
  if (showArchive && !hasArchive) setShowArchive(false);
  const archivedOnly = showArchive && hasArchive;
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [settledOpen, setSettledOpen] = useState(false);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const activeMachine = machines.find((m) => m.id === machineFilter) ?? machines[0];
  const showMachineBadge = machineFilter === ALL_MACHINES && machines.length > 1;

  const statusMap = useMemo(() => {
    const state = { ...useApp.getState(), sessions, threads, engineRunning, statusMarks };
    const map = new Map<string, ThreadStatus>();
    for (const s of sessions) map.set(s.id, statusOf(state, s.id));
    return map;
  }, [sessions, threads, engineRunning, statusMarks]);

  const folders = useFolders();
  const buckets = useMemo(
    () =>
      partitionMobileSessions({
        folders,
        sessions,
        pinnedIds,
        archived,
        archivedOnly,
        machineFilter,
        query,
        machineNames,
        statusFor: (id) => statusMap.get(id) ?? "idle",
      }),
    [folders, sessions, pinnedIds, archived, archivedOnly, machineFilter, query, machineNames, statusMap],
  );

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshSessions();
    } finally {
      setRefreshing(false);
    }
  };

  const machineLabelFor = (session: SessionSummary): string | undefined => {
    const host = hostOf(session);
    if (host === LOCAL_HOST) return "This computer";
    return machineNames[host] ?? host;
  };

  const toggleProject = (key: string) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className="rc-m-screen-in flex min-h-0 flex-1 flex-col">
      <header className="rc-m-safe-top rule-b flex shrink-0 items-center justify-between gap-2 bg-bg px-4 pb-3">
        <Pill
          quiet
          size="lg"
          onClick={onOpenMachineSheet}
          className="-ml-2 min-w-0 flex-1 justify-start px-3 font-semibold text-body text-fg"
        >
          <span
            aria-hidden
            className={cx(
              "size-2 shrink-0 rounded-full",
              enginePhase === "ready"
                ? activeMachine?.online !== false
                  ? "bg-success"
                  : "bg-warning"
                : "bg-fg-faint",
            )}
          />
          <span className="truncate">{activeMachine?.label ?? "RustCode"}</span>
          {machines.length > 1 && <ChevronDown size={13} className="shrink-0 text-fg-muted" />}
        </Pill>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label="Refresh threads"
            onClick={() => void onRefresh()}
            disabled={refreshing}
            className="rc-m-tap flex size-9 items-center justify-center rounded-full text-fg-muted active:bg-fill-strong disabled:opacity-40"
          >
            {refreshing ? <Spinner size={14} /> : <RefreshCw size={16} />}
          </button>
          <button
            type="button"
            aria-label="Settings"
            onClick={onOpenSettings}
            className="rc-m-tap flex size-9 items-center justify-center rounded-full text-fg-muted active:bg-fill-strong"
          >
            <Settings size={16} />
          </button>
          <Pill prominent size="lg" onClick={() => onOpenNewThread()} className="ml-1 h-9 px-3">
            <Plus size={14} />
            <span>New</span>
          </Pill>
        </div>
      </header>

      <div className="shrink-0 px-4 pt-3 pb-2">
        <div className="flex h-11 items-center gap-2 rounded-xl bg-surface px-3">
          <Search size={14} className="shrink-0 text-fg-faint" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search threads, projects, branches"
            aria-label="Search threads"
            className="min-w-0 flex-1 bg-transparent text-body text-fg outline-none placeholder:text-fg-faint"
          />
          {hasArchive && (
            <button
              type="button"
              aria-pressed={archivedOnly}
              className="rc-m-tap min-h-11 min-w-11 shrink-0 text-sub text-accent"
              onClick={() => setShowArchive(!archivedOnly)}
            >
              {archivedOnly ? "All threads" : "Archived"}
            </button>
          )}
          {query && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery("")}
              className="rc-m-tap flex size-7 items-center justify-center rounded-full text-fg-muted active:bg-fill-strong"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="rc-m-scroll rc-m-safe-bottom min-h-0 flex-1 px-4 pb-6">
        {waitingThreads > 0 && (
          <button
            type="button"
            onClick={onOpenInbox}
            className="rc-m-tap mb-4 flex w-full items-center gap-3 rounded-xl bg-warning/12 px-4 py-3 text-left active:bg-warning/20"
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-warning/20 text-warning">
              <Hand size={16} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-medium text-callout text-fg">
                {inboxItems.length} {inboxItems.length === 1 ? "request" : "requests"} in {waitingThreads}{" "}
                {waitingThreads === 1 ? "thread" : "threads"}
              </span>
              <span className="truncate text-caption text-fg-muted">{inboxItems[0]?.detail}</span>
            </span>
            <ChevronRight size={14} className="shrink-0 text-fg-muted" />
          </button>
        )}

        {!listed && sessions.length === 0 ? (
          <div className="flex flex-col gap-2 pt-2">
            {[0, 1, 2, 3, 4].map((idx) => (
              <div key={idx} className="flex items-center gap-3 rounded-xl px-3 py-3">
                <Skeleton className="size-3 rounded-full" />
                <div className="flex flex-1 flex-col gap-2">
                  <Skeleton className="h-4 w-3/4 rounded-md" />
                  <Skeleton className="h-3 w-1/3 rounded-md" />
                </div>
              </div>
            ))}
          </div>
        ) : buckets.totalVisible === 0 ? (
          <div className="flex flex-col items-center gap-3 py-16 text-center">
            <p className="font-medium text-title3 text-fg">
              {query
                ? archivedOnly
                  ? "No matching archived threads"
                  : "No matching threads"
                : "No threads yet"}
            </p>
            <p className="max-w-[260px] text-callout text-fg-muted">
              {query
                ? "Try a different title, project folder, or machine name."
                : "Start a new thread on this computer or any paired machine."}
            </p>
            {query ? (
              <Pill onClick={() => setQuery("")}>Clear search</Pill>
            ) : (
              <Pill prominent size="lg" onClick={() => onOpenNewThread()}>
                <Plus size={14} />
                <span>New thread</span>
              </Pill>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-5 pt-1">
            {buckets.pinned.length > 0 && (
              <section aria-label="Pinned">
                <div className="mb-1 flex items-center justify-between px-1">
                  <h2 className="font-medium text-sub text-fg-muted">Pinned</h2>
                  <span className="text-caption text-fg-faint tabular">{buckets.pinned.length}</span>
                </div>
                <div className="flex flex-col gap-0.5">
                  {buckets.pinned.map((session) => (
                    <ThreadRow
                      key={session.id}
                      session={session}
                      status={statusMap.get(session.id) ?? "idle"}
                      failed={Boolean(failedMap[session.id])}
                      attention={attentionByThread.get(session.id)}
                      pinned
                      showMachine={showMachineBadge}
                      machineLabel={machineLabelFor(session)}
                      now={now}
                      onOpen={() => onOpenThread(session.id)}
                      onActions={() => onThreadActions(session)}
                    />
                  ))}
                </div>
              </section>
            )}

            {buckets.projects.map((group) => {
              const isCollapsed = Boolean(collapsed[group.key]);
              return (
                <section key={group.key} aria-label={group.label}>
                  <div className="mb-1 flex items-center justify-between gap-2 px-1">
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      onClick={() => toggleProject(group.key)}
                      className="rc-m-tap flex min-w-0 flex-1 items-center gap-2 py-1 text-left"
                    >
                      {isCollapsed ? (
                        <ChevronRight size={13} className="shrink-0 text-fg-faint" />
                      ) : (
                        <ChevronDown size={13} className="shrink-0 text-fg-faint" />
                      )}
                      <ProjectMark name={group.label} />
                      <span className="truncate font-medium text-sub text-fg-muted">{group.label}</span>
                      <span className="shrink-0 text-caption text-fg-faint tabular">
                        {group.items.length}
                      </span>
                    </button>
                    {group.project && (
                      <button
                        type="button"
                        aria-label={`New thread in ${group.label}`}
                        onClick={() => onOpenNewThread(group.project)}
                        className="rc-m-tap flex size-8 shrink-0 items-center justify-center rounded-full text-fg-faint active:bg-fill-strong active:text-fg"
                      >
                        <Plus size={14} />
                      </button>
                    )}
                  </div>
                  {!isCollapsed && (
                    <div className="flex flex-col gap-0.5">
                      {group.items.map((session) => (
                        <ThreadRow
                          key={session.id}
                          session={session}
                          status={statusMap.get(session.id) ?? "idle"}
                          failed={Boolean(failedMap[session.id])}
                          attention={attentionByThread.get(session.id)}
                          pinned={pinnedSet.has(session.id)}
                          showMachine={showMachineBadge}
                          machineLabel={machineLabelFor(session)}
                          now={now}
                          onOpen={() => onOpenThread(session.id)}
                          onActions={() => onThreadActions(session)}
                        />
                      ))}
                    </div>
                  )}
                </section>
              );
            })}

            {buckets.settled.length > 0 && (
              <section aria-label="Settled">
                <button
                  type="button"
                  aria-expanded={settledOpen}
                  onClick={() => setSettledOpen((prev) => !prev)}
                  className="rc-m-tap mb-1 flex w-full items-center justify-between px-1 py-1 text-left"
                >
                  <span className="flex items-center gap-2">
                    {settledOpen ? (
                      <ChevronDown size={13} className="text-fg-faint" />
                    ) : (
                      <ChevronRight size={13} className="text-fg-faint" />
                    )}
                    <span className="font-medium text-sub text-fg-muted">Settled</span>
                  </span>
                  <span className="text-caption text-fg-faint tabular">{buckets.settled.length}</span>
                </button>
                {settledOpen && (
                  <div className="flex flex-col gap-0.5">
                    {buckets.settled.map((session) => (
                      <ThreadRow
                        key={session.id}
                        session={session}
                        status={statusMap.get(session.id) ?? "done"}
                        failed={Boolean(failedMap[session.id])}
                        attention={attentionByThread.get(session.id)}
                        pinned={pinnedSet.has(session.id)}
                        showMachine={showMachineBadge}
                        machineLabel={machineLabelFor(session)}
                        now={now}
                        onOpen={() => onOpenThread(session.id)}
                        onActions={() => onThreadActions(session)}
                      />
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
