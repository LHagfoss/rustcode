/**
 * Loops: live control room for scheduled, one-off, manual, and webhook agent runs across local and
 * paired machines. Leads with the LoopOrbit hero banner, repo sidebar with an Off bucket, search
 * and sort, chat-first New menu, Paused + P1-P4 priority groups, unified live-edit dialog,
 * Review Timeline/Board, and 1-click Templates.
 */

import { DropdownMenu } from "radix-ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type HarnessSnapshot, projectName } from "../acp/types";
import { catalogModelTitle } from "../lib/modelNames";
import {
  fetchFleetLoops,
  type HostLoopsState,
  loopKey,
  loopMachineLabel,
  remoteLoopError,
  runThreadKey,
} from "../state/fleetLoops";
import { lastAccountFor } from "../state/harnessActions";
import { newThreadAccountOn } from "../state/logins";
import {
  boardReviewItems,
  deleteLoop,
  groupReview,
  LOOP_PRIORITIES,
  type Loop,
  type LoopHubMember,
  type LoopPriority,
  loadReviewed,
  loopNeedsAttention,
  loopState,
  loopToDraft,
  rememberLoops,
  reviewItems,
  saveLoopResult,
  saveReviewed,
  startScheduler,
  unreviewedCountByLoop,
  useLoopThreads,
} from "../state/loops";
import { machineName, selfName, useLocalIdentity, useMachines } from "../state/machines";
import { askConfirm, errorText, loadMachineHarnesses, toast, useApp } from "../state/store";
import { LOCAL_HOST } from "../state/threadKeys";
import { prefillNewThread } from "../state/threadOpen";
import { setThreadStatus, statusOf } from "../state/threadStatus";
import { EngineClosed } from "./EngineClosed";
import { Clock, Folder, LayoutGrid, Plus, Search } from "./icons";
import { CheckCheck, Pause, Webhook } from "./iconsExtra";
import { JobCard, JobCardsSkeleton, listening } from "./JobCard";
import { JobDetails } from "./JobDetails";
import { JobReview, type ReviewFilter, type ReviewLayout } from "./JobReview";
import { showJob } from "./JobRunBar";
import { LoopDialog } from "./LoopDialog";
import { LoopGroupDivider, LoopOrbit } from "./LoopOrbit";
import { EmptyLoopsOverview, LoopTemplatesView } from "./LoopTemplates";
import { ViewHeader } from "./MainHeader";
import { Callout, cx, MenuContent, menuItem, Pill, Segments, Spinner } from "./primitives";
import { Select } from "./Select";
import { Loading } from "./settingsKit";

const IDLE_REFRESH_MS = 30_000;
const RUNNING_REFRESH_MS = 5_000;
const ALL_MACHINES = "all";

type Tab = "jobs" | "review" | "templates";
type RepoScope = "all" | "off" | `repo:${string}`;
type SortMode = "next" | "alpha" | "project";

const NEW_LOOP_CHAT_OPTIONS = [
  {
    label: "On a schedule",
    description: "Every hour, every weekday at 9…",
    prompt: "Create a new autopilot that runs on a schedule to ",
  },
  {
    label: "Once",
    description: "At a time, or in 30 minutes",
    prompt: "Create a new autopilot that runs once to ",
  },
  {
    label: "On a webhook",
    description: "Runs when a URL gets a POST",
    prompt: "Create a new autopilot that runs on a webhook to ",
  },
  {
    label: "Describe it in chat",
    description: "An agent sets it up for you",
    prompt: "Create a new autopilot to ",
  },
] as const;

export { showJob };

function jobAgent(
  loop: Loop,
  harnesses: HarnessSnapshot | null,
  signedOut: Parameters<typeof newThreadAccountOn>[2],
): string {
  if (loop.threadId) return "Existing thread";
  const harness = harnesses?.harnesses.find(
    (item) => item.id === (loop.harness || harnesses.default.harness),
  );
  const effectiveAccountId =
    loop.account ||
    (!loop.machine && !loop.host && harness
      ? newThreadAccountOn(harness, lastAccountFor(harness.id), signedOut)
      : null) ||
    undefined;
  const account = harness?.accounts?.find((item) => item.id === effectiveAccountId);
  return [
    harness?.name ?? loop.harness,
    account?.name ?? effectiveAccountId,
    catalogModelTitle(loop.model, harness),
    loop.effort && `${loop.effort} effort`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function offHarnessOf(
  loop: Loop,
  harnesses: HarnessSnapshot | null,
): { id: string; name: string } | undefined {
  if (loop.threadId || loop.host || loop.machine || !harnesses) return undefined;
  const harness = harnesses.harnesses.find((item) => item.id === (loop.harness || harnesses.default.harness));
  return harness?.installed && !harness.enabled ? { id: harness.id, name: harness.name } : undefined;
}

export function Loops() {
  const engine = useApp((s) => s.engine);
  const enginePhase = engine.phase;
  const offline = engine.phase === "closed" ? <EngineClosed detail={engine.detail} /> : null;
  const connectedHosts = useApp((s) => s.connectedHosts);
  const sessions = useApp((s) => s.sessions);
  const harnesses = useApp((s) => s.harnesses);
  const remoteHarnesses = useApp((s) => s.remoteHarnesses);
  const signedOut = useApp((s) => s.signedOutLogins);
  const statusMarks = useApp((s) => s.statusMarks);
  const projectCwd = useApp((s) => s.projectCwd);
  const machines = useMachines((s) => s.machines);
  const local = useLocalIdentity();
  const localName = local.displayName ?? selfName();

  const [byHost, setByHost] = useState<Record<string, HostLoopsState> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scopeHost, setScopeHost] = useState<string>(ALL_MACHINES);
  const [repoScope, setRepoScope] = useState<RepoScope>("all");
  const [query, setQuery] = useState("");
  const [sortMode, setSortMode] = useState<SortMode>("next");
  const [tab, setTab] = useState<Tab>("jobs");
  const [reviewLayout, setReviewLayout] = useState<ReviewLayout>("list");
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>("to-review");
  const [detailsKey, setDetailsKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<Loop | null>(null);
  const [duplicating, setDuplicating] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [startingHost, setStartingHost] = useState<string | null>(null);
  const [reviewed, setReviewed] = useState(loadReviewed);
  const [now, setNow] = useState(() => Date.now());

  const connectedKey = connectedHosts.join(",");
  const reload = useCallback(async () => {
    if (enginePhase !== "ready") return;
    const hosts = connectedKey ? connectedKey.split(",") : [];
    const result = await fetchFleetLoops(hosts);
    if (result.localError && !result.byHost[LOCAL_HOST]) {
      setError(result.localError);
      return;
    }
    setError(null);
    setByHost(result.byHost);
    const every = Object.values(result.byHost).flatMap((entry) => entry.loops);
    rememberLoops(every, (loop, run) => runThreadKey(loop, run, useMachines.getState().machines, localName));
  }, [enginePhase, connectedKey, localName]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const allLoops = useMemo(
    () => (byHost ? Object.values(byHost).flatMap((entry) => entry.loops) : []),
    [byHost],
  );
  const hasRunning = allLoops.some((loop) => loopState(loop) === "running");

  useEffect(() => {
    const interval = hasRunning ? RUNNING_REFRESH_MS : IDLE_REFRESH_MS;
    const timer = setInterval(() => {
      setNow(Date.now());
      void reload();
    }, interval);
    return () => clearInterval(timer);
  }, [reload, hasRunning]);

  useEffect(() => {
    for (const host of connectedHosts) {
      if (byHost?.[host]?.loops.length && !remoteHarnesses[host]) {
        void loadMachineHarnesses(host, { report: false });
      }
    }
  }, [connectedHosts, byHost, remoteHarnesses]);

  const hasPeers = machines.length > 0;
  const effectiveScope =
    hasPeers &&
    (scopeHost === ALL_MACHINES || scopeHost === LOCAL_HOST || machines.some((m) => m.id === scopeHost))
      ? scopeHost
      : hasPeers
        ? ALL_MACHINES
        : LOCAL_HOST;

  const hostLoops = useMemo(
    () =>
      effectiveScope === ALL_MACHINES ? allLoops : allLoops.filter((loop) => loop.host === effectiveScope),
    [allLoops, effectiveScope],
  );

  const hostLabel = useCallback(
    (host: string) => {
      if (!host) return localName;
      const machine = machines.find((entry) => entry.id === host);
      return machine ? machineName(machine) : host;
    },
    [machines, localName],
  );

  const act = useCallback(
    (what: string, run: () => Promise<void>) => {
      void run().then(
        () => {
          toast(what, "success");
          setNow(Date.now());
          void reload();
        },
        (e) => toast(errorText(e), "error"),
      );
    },
    [reload],
  );

  const openJob = useCallback((loop: Loop, duplicate = false) => {
    setEditing(loop);
    setDuplicating(duplicate);
    setDialogOpen(true);
  }, []);

  const openChatWithPrompt = useCallback(
    (prompt: string, workspace?: string) => {
      prefillNewThread(prompt, { cwd: workspace || projectCwd || undefined });
    },
    [projectCwd],
  );

  const fixLoopInChat = useCallback(
    (loop: Loop, reason: string) => {
      const prompt = [
        `Fix my paused loop "${loop.name}" (id: ${loop.id}).`,
        `It paused with error: ${reason}`,
        `Inspect its configuration and recent run history, diagnose why it failed, and propose or apply the fix.`,
      ].join("\n\n");
      openChatWithPrompt(prompt, loop.workspace);
    },
    [openChatWithPrompt],
  );

  const reveal = useLoopThreads((s) => s.reveal);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!reveal || !byHost) return;
    const match = allLoops.find(
      (loop) => loopKey(loop) === reveal || loop.id === reveal || loop.name === reveal,
    );
    if (!match) return;
    setTab("jobs");
    setRepoScope("all");
    if (effectiveScope !== ALL_MACHINES && effectiveScope !== match.host) setScopeHost(ALL_MACHINES);
    useLoopThreads.setState({ reveal: null });
    setDetailsKey(loopKey(match));
    requestAnimationFrame(() =>
      listRef.current
        ?.querySelector(`[data-loop="${CSS.escape(loopKey(match))}"]`)
        ?.scrollIntoView({ block: "nearest" }),
    );
  }, [reveal, byHost, allLoops, effectiveScope]);

  const repoBuckets = useMemo(() => {
    const map = new Map<string, { label: string; count: number }>();
    let offCount = 0;
    for (const loop of hostLoops) {
      const isOff = loop.paused && !loopNeedsAttention(loop);
      if (isOff) {
        offCount += 1;
        continue;
      }
      const label = projectName(loop.workspace) || "Other";
      const existing = map.get(label);
      if (existing) existing.count += 1;
      else map.set(label, { label, count: 1 });
    }
    const repos = [...map.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    return { repos, offCount, activeTotal: repos.reduce((sum, r) => sum + r.count, 0) };
  }, [hostLoops]);

  const activeRepoScope: RepoScope =
    repoScope === "all" ||
    repoScope === "off" ||
    repoBuckets.repos.some((repo) => `repo:${repo.label}` === repoScope)
      ? repoScope
      : "all";

  const normalizedQuery = query.trim().toLowerCase();
  const filteredLoops = useMemo(() => {
    return hostLoops.filter((loop) => {
      if (activeRepoScope === "off") {
        if (!(loop.paused && !loopNeedsAttention(loop))) return false;
      } else {
        if (loop.paused && !loopNeedsAttention(loop)) return false;
        if (
          activeRepoScope.startsWith("repo:") &&
          `repo:${projectName(loop.workspace) || "Other"}` !== activeRepoScope
        ) {
          return false;
        }
      }
      if (!normalizedQuery) return true;
      return (
        loop.name.toLowerCase().includes(normalizedQuery) ||
        loop.prompt.toLowerCase().includes(normalizedQuery) ||
        (projectName(loop.workspace) ?? "").toLowerCase().includes(normalizedQuery)
      );
    });
  }, [hostLoops, activeRepoScope, normalizedQuery]);

  const sortLoops = useCallback(
    (list: Loop[]) => {
      const byName = (a: Loop, b: Loop) => a.name.localeCompare(b.name);
      if (sortMode === "alpha") return [...list].sort(byName);
      if (sortMode === "project") {
        return [...list].sort(
          (a, b) =>
            (projectName(a.workspace) || "").localeCompare(projectName(b.workspace) || "") || byName(a, b),
        );
      }
      return [...list].sort((a, b) => (a.nextDueAt ?? Infinity) - (b.nextDueAt ?? Infinity) || byName(a, b));
    },
    [sortMode],
  );

  const pausedLoops = useMemo(
    () => sortLoops(filteredLoops.filter((loop) => loopNeedsAttention(loop))),
    [filteredLoops, sortLoops],
  );
  const activeLoops = useMemo(
    () =>
      sortLoops(
        filteredLoops.filter(
          (loop) =>
            !loopNeedsAttention(loop) && (loopState(loop) === "running" || !loop.paused || listening(loop)),
        ),
      ),
    [filteredLoops, sortLoops],
  );
  const offLoops = useMemo(
    () => (activeRepoScope === "off" ? sortLoops(filteredLoops) : []),
    [activeRepoScope, filteredLoops, sortLoops],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: statusMarks is what statusOf reads
  const open = useMemo(() => {
    const listed = new Set(sessions.map((session) => session.id));
    const state = useApp.getState();
    return (id: string) => listed.has(id) && statusOf(state, id) !== "done";
  }, [sessions, statusMarks]);

  const review = useMemo(
    () => groupReview(reviewItems(hostLoops, open, reviewed, now)),
    [hostLoops, open, reviewed, now],
  );
  const boardItems = useMemo(
    () => boardReviewItems(hostLoops, open, reviewed, now),
    [hostLoops, open, reviewed, now],
  );
  const unreviewedByLoop = useMemo(() => unreviewedCountByLoop(review, loopKey), [review]);

  const toReviewCount = useMemo(
    () =>
      boardItems.filter(
        (item) =>
          !item.reviewed &&
          (item.status === "needs-you" || item.status === "failed" || item.status === "running"),
      ).length,
    [boardItems],
  );
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const failedToday = useMemo(
    () =>
      boardItems.filter((item) => item.status === "failed" && !item.reviewed && item.at >= startOfToday)
        .length,
    [boardItems, startOfToday],
  );
  const needsYouTotal = useMemo(
    () => boardItems.filter((item) => item.status === "needs-you" && !item.reviewed).length,
    [boardItems],
  );

  const knownProjects = useMemo(() => {
    const set = new Set<string>();
    if (projectCwd) set.add(projectCwd);
    for (const loop of allLoops) {
      if (loop.workspace) set.add(loop.workspace);
    }
    for (const session of sessions) {
      if (session.cwd) set.add(session.cwd);
    }
    return [...set];
  }, [projectCwd, allLoops, sessions]);

  const markReviewed = (runIds: readonly string[]) => {
    const next = new Set(reviewed);
    for (const id of runIds) next.add(id);
    setReviewed(next);
    saveReviewed(next);
  };

  const toggleReviewed = (runId: string, isReviewed: boolean) => {
    const next = new Set(reviewed);
    if (isReviewed) next.add(runId);
    else next.delete(runId);
    setReviewed(next);
    saveReviewed(next);
  };

  const reviewAndSettle = (runIds: readonly string[], threadId?: string) => {
    markReviewed(runIds);
    if (threadId) void setThreadStatus(threadId, "done");
  };

  const confirmDelete = (loop: Loop, onDeleted?: () => void) => {
    askConfirm({
      title: `Delete “${loop.name}”?`,
      message: "It stops at once, and its run history goes with it. The threads it started stay.",
      action: "Delete",
      destructive: true,
      run: async () => {
        await deleteLoop(loop.id, loop.host);
        toast("Autopilot deleted", "success");
        setNow(Date.now());
        onDeleted?.();
        void reload();
      },
    });
  };

  const startDaemon = async (host: string) => {
    setStartingHost(host);
    try {
      await startScheduler(host);
      toast(host ? `The scheduler is running on ${hostLabel(host)}` : "The scheduler is running", "success");
      await reload();
    } catch (e) {
      toast(remoteLoopError(e, hostLabel(host)), "error");
    } finally {
      setStartingHost(null);
    }
  };

  const openNew = () => {
    setEditing(null);
    setDuplicating(false);
    setDialogOpen(true);
  };

  const live =
    editing && !duplicating ? allLoops.find((loop) => loopKey(loop) === loopKey(editing)) : undefined;

  const daemonRunningByHost = useMemo(() => {
    const map: Record<string, boolean> = {};
    if (byHost) {
      for (const [host, state] of Object.entries(byHost)) {
        if (!state.unsupported && !state.error) map[host] = state.daemonRunning;
      }
    }
    return map;
  }, [byHost]);

  const remoteHubMembers = useMemo(() => {
    const map: Record<string, LoopHubMember[]> = {};
    if (byHost) {
      for (const [host, state] of Object.entries(byHost)) {
        if (host && state.hubMembers?.length) map[host] = state.hubMembers;
      }
    }
    return map;
  }, [byHost]);

  const unsupportedHosts = useMemo(() => {
    const set = new Set<string>();
    if (byHost) {
      for (const [host, state] of Object.entries(byHost)) {
        if (state.unsupported) set.add(host);
      }
    }
    return set;
  }, [byHost]);

  const scopeMachine =
    effectiveScope !== ALL_MACHINES && effectiveScope !== LOCAL_HOST
      ? machines.find((m) => m.id === effectiveScope)
      : undefined;
  const scopeOffline = Boolean(scopeMachine && scopeMachine.state !== "connected");
  const scopeState = effectiveScope === ALL_MACHINES ? undefined : byHost?.[effectiveScope];

  const stoppedHosts = useMemo(() => {
    if (!byHost) return [];
    const list = effectiveScope === ALL_MACHINES ? Object.values(byHost) : scopeState ? [scopeState] : [];
    return list.filter((entry) => !entry.daemonRunning && !entry.unsupported && !entry.error);
  }, [byHost, effectiveScope, scopeState]);

  const anyDaemonRunning = Boolean(byHost && Object.values(byHost).some((entry) => entry.daemonRunning));
  const showMachineTag = hasPeers && effectiveScope === ALL_MACHINES;
  const defaultDialogHost =
    effectiveScope !== ALL_MACHINES && !scopeOffline && !unsupportedHosts.has(effectiveScope)
      ? effectiveScope
      : LOCAL_HOST;

  const filterOptions = useMemo(() => {
    if (!hasPeers) return [];
    return [
      { value: ALL_MACHINES, label: "All machines" },
      { value: LOCAL_HOST, label: `${localName} (this computer)` },
      ...machines.map((machine) => ({
        value: machine.id,
        label: machine.state === "connected" ? machineName(machine) : `${machineName(machine)} (offline)`,
      })),
    ];
  }, [hasPeers, localName, machines]);

  const showToolbar = Boolean(byHost && (anyDaemonRunning || hasPeers));
  const canCreate = Boolean(byHost && (anyDaemonRunning || hasPeers));
  const details = allLoops.find((loop) => loopKey(loop) === detailsKey);

  const renderCard = (loop: Loop) => {
    const loopHarnesses = loop.host ? (remoteHarnesses[loop.host] ?? harnesses) : harnesses;
    return (
      <JobCard
        key={loopKey(loop)}
        loop={loop}
        now={now}
        agent={jobAgent(loop, loopHarnesses, signedOut)}
        unreviewedCount={unreviewedByLoop[loopKey(loop)] ?? 0}
        offHarness={offHarnessOf(loop, harnesses)}
        machineLabel={
          showMachineTag || loop.machine ? loopMachineLabel(loop, machines, localName) : undefined
        }
        onOpen={() => setDetailsKey(loopKey(loop))}
        onEdit={() => openJob(loop)}
        onDuplicate={() => openJob(loop, true)}
        onDelete={() => confirmDelete(loop)}
        onFix={(reason) => fixLoopInChat(loop, reason)}
        onPriorityChange={(priority: LoopPriority) =>
          act(`Priority set to P${priority}`, async () => {
            await saveLoopResult({ ...loopToDraft(loop), priority }, loop.host);
          })
        }
        act={act}
      />
    );
  };

  return (
    <main className="flex min-h-0 flex-1 flex-col" aria-label="Autopilots" data-focus-area="main">
      <ViewHeader />
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-6 pt-2 pb-10">
          {offline}
          {showToolbar && (
            <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">
              <Segments
                label="View"
                value={tab}
                options={[
                  {
                    value: "jobs",
                    label: hostLoops.length ? `Autopilots ${hostLoops.length}` : "Autopilots",
                  },
                  { value: "review", label: toReviewCount ? `Review ${toReviewCount}` : "Review" },
                  { value: "templates", label: "Templates" },
                ]}
                onChange={setTab}
              />
              {hasPeers && (
                <Select
                  label="Machine"
                  value={effectiveScope}
                  options={filterOptions}
                  onChange={setScopeHost}
                />
              )}
              <span className="flex-1" />
              {tab === "jobs" && hostLoops.length > 0 && (
                <>
                  <div className="relative w-44 sm:w-52">
                    <Search
                      size={13}
                      className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-faint"
                    />
                    <input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Search autopilots"
                      aria-label="Search autopilots"
                      className="h-8 w-full rounded-full bg-fill-subtle pr-3 pl-8 text-callout text-fg keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40 placeholder:text-fg-faint focus:bg-fill"
                    />
                  </div>
                  <Select
                    label="Sort"
                    value={sortMode}
                    options={[
                      { value: "next", label: "Next run" },
                      { value: "alpha", label: "Autopilot name" },
                      { value: "project", label: "Project" },
                    ]}
                    onChange={(v) => setSortMode(v as SortMode)}
                  />
                </>
              )}
              {tab === "review" && (
                <>
                  <Segments
                    label="Review filter"
                    value={reviewFilter}
                    options={[
                      { value: "to-review", label: "To review" },
                      { value: "all", label: "All" },
                    ]}
                    onChange={setReviewFilter}
                  />
                  <Segments
                    label="Review layout"
                    value={reviewLayout}
                    options={[
                      { value: "list", label: "List" },
                      { value: "board", label: "Board" },
                    ]}
                    onChange={setReviewLayout}
                  />
                  {review.length > 0 && (
                    <Pill quiet onClick={() => markReviewed(review.flatMap((group) => group.runIds))}>
                      <CheckCheck size={13} />
                      Mark all
                    </Pill>
                  )}
                </>
              )}
              {canCreate && (
                <>
                  <Pill prominent onClick={openNew}>
                    <Plus size={13} /> New autopilot
                  </Pill>
                  <DropdownMenu.Root modal={false}>
                    <DropdownMenu.Trigger asChild>
                      <Pill quiet>Create in chat</Pill>
                    </DropdownMenu.Trigger>
                    <MenuContent align="end" className="w-64">
                      {NEW_LOOP_CHAT_OPTIONS.map((option) => (
                        <DropdownMenu.Item
                          key={option.label}
                          className={cx(menuItem, "items-start py-2")}
                          onSelect={() => openChatWithPrompt(option.prompt)}
                        >
                          {option.label === "On a webhook" ? (
                            <Webhook size={13} className="mt-0.5 shrink-0 text-fg-muted" />
                          ) : (
                            <Clock size={13} className="mt-0.5 shrink-0 text-fg-muted" />
                          )}
                          <span className="flex min-w-0 flex-col">
                            <span className="font-medium text-callout text-fg">{option.label}</span>
                            <span className="text-caption text-fg-faint">{option.description}</span>
                          </span>
                        </DropdownMenu.Item>
                      ))}
                    </MenuContent>
                  </DropdownMenu.Root>
                </>
              )}
            </div>
          )}

          {!byHost ? (
            offline ? null : error ? (
              <Loading error={error} onRetry={() => void reload()} />
            ) : (
              <JobCardsSkeleton />
            )
          ) : scopeOffline && scopeMachine ? (
            <Callout tone="warning">
              {machineName(scopeMachine)} is offline. Connect to it to view or edit its autopilots.
            </Callout>
          ) : scopeState?.unsupported && scopeMachine ? (
            <Callout tone="warning">
              Update RustCode on {machineName(scopeMachine)} to view and manage its autopilots from here.
            </Callout>
          ) : (
            <>
              {stoppedHosts.map((entry) => {
                const name = entry.host ? hostLabel(entry.host) : null;
                return (
                  <Callout
                    key={entry.host || "local"}
                    tone="warning"
                    action={
                      <Pill
                        size="sm"
                        disabled={startingHost === entry.host}
                        onClick={() => void startDaemon(entry.host)}
                      >
                        {startingHost === entry.host ? <Spinner size={12} /> : null}
                        Start scheduler
                      </Pill>
                    }
                  >
                    {name ? (
                      <>
                        The scheduler on <span className="font-medium">{name}</span> is stopped, so its
                        autopilots cannot be listed or run.
                      </>
                    ) : (
                      <>
                        The scheduler is stopped, so autopilots cannot be listed or run. It runs in the
                        background, apart from the app, as <span className="font-mono">rc daemon start</span>{" "}
                        does.
                      </>
                    )}
                  </Callout>
                );
              })}

              {tab === "templates" ? (
                <LoopTemplatesView
                  loops={allLoops}
                  projects={knownProjects}
                  host={defaultDialogHost}
                  onCreated={(name) => {
                    toast(`Turned on "${name}"`, "success");
                    setTab("jobs");
                    void reload();
                  }}
                  onError={(e) => toast(errorText(e), "error")}
                />
              ) : tab === "review" ? (
                <JobReview
                  items={boardItems}
                  layout={reviewLayout}
                  filter={reviewFilter}
                  now={now}
                  showMachine={showMachineTag}
                  onToggleReviewed={toggleReviewed}
                  onReviewAndSettle={reviewAndSettle}
                  onEditJob={(loop) => openJob(loop)}
                />
              ) : hostLoops.length === 0 ? (
                (anyDaemonRunning || hasPeers) && (
                  <EmptyLoopsOverview
                    projects={knownProjects}
                    host={defaultDialogHost}
                    onCreated={(name) => {
                      toast(`Turned on "${name}"`, "success");
                      void reload();
                    }}
                    onError={(e) => toast(errorText(e), "error")}
                    onNewChat={() => openChatWithPrompt("Create a new autopilot to ")}
                    onNewManual={openNew}
                  />
                )
              ) : (
                <div className="grid items-start gap-6 lg:grid-cols-[11rem_minmax(0,1fr)]">
                  <nav aria-label="Projects" className="flex flex-row gap-0.5 overflow-x-auto lg:flex-col">
                    <span className="hidden px-2 pb-1 font-semibold text-caption uppercase tracking-wider text-fg-muted lg:block">
                      Repos
                    </span>
                    <button
                      type="button"
                      aria-current={activeRepoScope === "all" ? "true" : undefined}
                      onClick={() => setRepoScope("all")}
                      className={cx(
                        "flex h-8 shrink-0 items-center gap-2 rounded-lg px-2 text-callout lg:w-full",
                        activeRepoScope === "all"
                          ? "bg-surface font-medium text-fg"
                          : "text-fg-muted hover:bg-fill-subtle hover:text-fg",
                      )}
                    >
                      <LayoutGrid size={13} className="shrink-0 text-fg-muted" />
                      <span className="truncate">All</span>
                      <span className="tabular ml-auto text-caption text-fg-muted">
                        {repoBuckets.activeTotal}
                      </span>
                    </button>
                    {repoBuckets.repos.map((repo) => {
                      const id: RepoScope = `repo:${repo.label}`;
                      const active = activeRepoScope === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          aria-current={active ? "true" : undefined}
                          onClick={() => setRepoScope(id)}
                          className={cx(
                            "flex h-8 shrink-0 items-center gap-2 rounded-lg px-2 text-callout lg:w-full",
                            active
                              ? "bg-surface font-medium text-fg"
                              : "text-fg-muted hover:bg-fill-subtle hover:text-fg",
                          )}
                        >
                          <Folder size={13} className="shrink-0 text-fg-muted" />
                          <span className="truncate">{repo.label}</span>
                          <span className="tabular ml-auto text-caption text-fg-muted">{repo.count}</span>
                        </button>
                      );
                    })}
                    <div aria-hidden className="my-1.5 hidden h-px bg-border lg:block" />
                    <button
                      type="button"
                      aria-current={activeRepoScope === "off" ? "true" : undefined}
                      onClick={() => setRepoScope("off")}
                      className={cx(
                        "flex h-8 shrink-0 items-center gap-2 rounded-lg px-2 text-callout lg:w-full",
                        activeRepoScope === "off"
                          ? "bg-surface font-medium text-fg"
                          : "text-fg-muted hover:bg-fill-subtle hover:text-fg",
                      )}
                    >
                      <Pause size={13} className="shrink-0 text-fg-muted" />
                      <span className="truncate">Off</span>
                      <span className="tabular ml-auto text-caption text-fg-muted">
                        {repoBuckets.offCount}
                      </span>
                    </button>
                  </nav>

                  <div className="flex min-w-0 flex-col gap-5">
                    {activeRepoScope === "off" ? (
                      offLoops.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-callout text-fg-muted">
                          {normalizedQuery
                            ? `No off autopilots match "${query}".`
                            : "No autopilots are turned off."}
                        </div>
                      ) : (
                        <section aria-label="Off" className="flex flex-col gap-2">
                          <LoopGroupDivider label="Off" count={offLoops.length} tone="muted" />
                          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
                            {offLoops.map(renderCard)}
                          </ul>
                        </section>
                      )
                    ) : (
                      <>
                        <details className="group rounded-xl border border-border px-4 py-3">
                          <summary className="cursor-pointer text-callout text-fg-muted">
                            <span className="mr-3 font-semibold text-fg">Autopilots</span>
                            {activeLoops.length} active · {needsYouTotal}{" "}
                            {needsYouTotal === 1 ? "needs" : "need"} attention
                            <span className="float-right text-caption group-open:hidden">Show activity</span>
                          </summary>
                          <LoopOrbit
                            activeLoops={activeLoops}
                            allLoops={hostLoops}
                            needsYou={needsYouTotal}
                            failedToday={failedToday}
                            now={now}
                            onOpenReview={() => setTab("review")}
                          />
                        </details>
                        {pausedLoops.length > 0 && (
                          <section aria-label="Paused" className="flex flex-col gap-2">
                            <LoopGroupDivider label="Paused" count={pausedLoops.length} tone="danger" />
                            <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
                              {pausedLoops.map(renderCard)}
                            </ul>
                          </section>
                        )}
                        {activeLoops.length === 0 ? (
                          <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-callout text-fg-muted">
                            {normalizedQuery
                              ? `No autopilots match "${query}".`
                              : "No active autopilots in this view."}
                          </div>
                        ) : (
                          LOOP_PRIORITIES.map((priority) => {
                            const group = activeLoops.filter((loop) => loop.priority === priority);
                            if (!group.length) return null;
                            return (
                              <section
                                key={priority}
                                aria-label={`Priority ${priority}`}
                                className="flex flex-col gap-2"
                              >
                                <LoopGroupDivider
                                  label={`P${priority}`}
                                  count={group.length}
                                  tone={
                                    priority === 1
                                      ? "danger"
                                      : priority === 2
                                        ? "warning"
                                        : priority === 3
                                          ? "accent"
                                          : "muted"
                                  }
                                />
                                <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
                                  {group.map(renderCard)}
                                </ul>
                              </section>
                            );
                          })
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {details && (
        <JobDetails
          offHarness={offHarnessOf(details, harnesses)}
          loop={details}
          now={now}
          agent={jobAgent(
            details,
            details.host ? (remoteHarnesses[details.host] ?? harnesses) : harnesses,
            signedOut,
          )}
          machine={loopMachineLabel(details, machines, localName)}
          onClose={() => setDetailsKey(null)}
          onEdit={() => {
            setDetailsKey(null);
            openJob(details);
          }}
          onDuplicate={() => {
            setDetailsKey(null);
            openJob(details, true);
          }}
          onDelete={() =>
            confirmDelete(details, () => {
              setDetailsKey(null);
            })
          }
          onFix={(reason) => fixLoopInChat(details, reason)}
          onOpenReview={() => setTab("review")}
          onRunOpened={(runId) => markReviewed([runId])}
          act={act}
        />
      )}

      <LoopDialog
        open={dialogOpen}
        loop={editing}
        duplicate={duplicating}
        defaultHost={defaultDialogHost}
        daemonRunningByHost={daemonRunningByHost}
        remoteHubMembers={remoteHubMembers}
        unsupportedHosts={unsupportedHosts}
        runs={live?.runs}
        running={live ? loopState(live) === "running" : false}
        onOpenChange={setDialogOpen}
        onDelete={
          editing && !duplicating
            ? () =>
                confirmDelete(editing, () => {
                  setDialogOpen(false);
                })
            : undefined
        }
        onSaved={() => {
          toast(editing && !duplicating ? "Autopilot saved" : "Autopilot created", "success");
          void reload();
        }}
      />
    </main>
  );
}
