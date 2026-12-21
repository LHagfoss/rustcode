import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { SessionSummary } from "../acp/types";
import type { ThreadStatus } from "../acp/v2";
import { isImeEvent } from "../lib/ime";
import { listCommandFor } from "../lib/keys";
import { onFileDrop } from "../lib/native";
import { appPlatform, primaryModifier } from "../lib/platform";
import { readStorage, writeStorage } from "../lib/storage";
import { useClock } from "../lib/useNow";
import type { StackAgent } from "../state/agentStack";
import { branchRows, ownersWithout, settledDelegates } from "../state/branches";
import { type ChildInfo, childInfo } from "../state/children";
import { type DelegateOrigin, detachedDelegates, originFrom } from "../state/delegateOrigin";
import { sessionsListed } from "../state/engine";
import { addDroppedFolders } from "../state/folders";
import { stateOf } from "../state/host";
import { isJobRunThread, useLoopThreads } from "../state/loops";
import { useMachines } from "../state/machines";
import { projectLabel } from "../state/projectBook";
import {
  cachedPulls,
  linkedPullNumber,
  loadPulls,
  projectFolders,
  pullForBranch,
  pullForNumber,
  pullsVersion,
  subscribePulls,
} from "../state/pulls";
import { pendingSummary, setupInProgress } from "../state/setup";
import { byProjectName, type ProjectGroup } from "../state/sidebarGroups";
import { hideFolderHere, useShownThreads } from "../state/sidebarHidden";
import { applyOrder, moveBy, rememberOrder, type SidebarOrder, sectionOrderKey } from "../state/sidebarOrder";
import {
  PREF,
  SETTLE_AFTER_DEFAULT_DAYS,
  settleAfterDays,
  settleAfterMs,
  usePref,
  useSidebarDensity,
  useSidebarSort,
} from "../state/sidebarPrefs";
import {
  cleanFolds,
  contextRow,
  type HiddenKind,
  hiddenKind,
  isNestedKey,
  isShelf,
  keepListed,
  listedPicks,
  nextRow,
  type OrderKey,
  type OrderRow,
  type OrderSection,
  placeSetup,
  placeThread,
  rangeRows,
  rowIdOf,
  rowKeyAction,
  rowVariant,
  type SectionId,
  type ShelfId,
  type SidebarLayout,
  sectionsOf,
  shelfKey,
  shelfOpen,
  shelfRows,
  sortSection,
  visibleRows,
} from "../state/sidebarRows";
import { sidebarScope } from "../state/sidebarScope";
import {
  selectThread,
  setPinned,
  settleThreads,
  statusOf,
  threadSeenAt,
  toast,
  unsettleThreads,
  useApp,
  useShortcutHint,
  wakeSnoozed,
} from "../state/store";
import { isRunning, sidebarIdle } from "../state/thread";
import { rememberSidebarOrder } from "../state/threadActions";
import {
  folderOrderKey,
  groupSections,
  isProjectKey,
  projectFoldersForThreads,
  projectRows,
  useFolders,
} from "../state/threadFolders";
import { splitThreadKey } from "../state/threadKeys";
import { projectMovingFolders, useMovingMachineFolders } from "../state/threadMoveMachine";
import { startFromLatest, startNewThreadFromContext } from "../state/threadOpen";
import { useVisibility } from "../state/threadVisibility";
import {
  listedSinceOf,
  openChain,
  parentOf as parentOfThread,
  threadCreatedAt,
  topLevel,
} from "../state/topLevel";
import { showsPage } from "../state/viewActions";
import { useWaitingMap } from "../state/waiting";
import { CustomSnooze } from "./CustomSnooze";
import { Fold } from "./Fold";
import {
  DropPreview,
  FolderControls,
  GroupDialog,
  LooseDropSpace,
  LooseThreads,
  ThreadDropActions,
} from "./FolderControls";
import { FOLDER_DROP_ATTR, overFolderDrop } from "./folderDropTarget";
import { GlideHighlight } from "./GlideHighlight";
import { AlarmClock, CircleCheck, CircleDashed, FolderPlus } from "./icons";
import { ProjectHeader } from "./ProjectHeader";
import { cx, Pill, Tooltip } from "./primitives";
import { countOpenPulls } from "./projectPullCount";
import {
  BranchRows,
  MAX_BRANCH_ROWS,
  ROW_GAP,
  SHELF_FIRST,
  SHELF_STEP,
  ShelfHeader,
  ShelfMore,
} from "./SidebarFolds";
import { SidebarFooter } from "./SidebarFooter";
import { ThreadRowsSkeleton } from "./SidebarRowLayout";
import { SidebarRowMotion } from "./SidebarRowMotion";
import { SidebarSearch, useSidebarSearch } from "./SidebarSearch";
import { PendingRow, ThreadRow } from "./SidebarThreadRow";
import { SidebarTitlebar } from "./SidebarTitlebar";
import { ProjectFilterChip, ProjectScope } from "./SidebarToolbar";
import type { DragHome } from "./sidebarDrag";
import { SIDEBAR_ROW_RADIUS } from "./sidebarRowStyle";
import { LIGHTS_INSET } from "./Titlebar";
import { dragGroups, useFolderDrag } from "./useFolderDrag";
import { useProjectFolds } from "./useProjectFolds";

// The title row starts past the traffic lights and ends in the sidebar's toggle, so the sidebar
// cannot be narrower than that row: the lights' inset, then room for the toggle.
const MIN = LIGHTS_INSET + 140;
const MAX = 460;
/** What the sidebar is wide before it is dragged, and what a double-click on its edge puts back. */
const DEFAULT_WIDTH = 288;

const SHELF_ICONS: Record<ShelfId, typeof AlarmClock> = {
  working: CircleDashed,
  snoozed: AlarmClock,
  settled: CircleCheck,
};

export function useSidebarWidth() {
  const [width, setWidth] = useState(() =>
    Math.max(MIN, Number(readStorage("rustcode.sidebarWidth")) || DEFAULT_WIDTH),
  );
  useEffect(() => {
    // Not persisted in a private window.
    writeStorage("rustcode.sidebarWidth", String(width));
  }, [width]);
  return [width, setWidth] as const;
}

/** The list's sections by name: the one Threads list, and the shelves that close it. */
const LABELS: Record<SectionId, string> = {
  working: "Working",
  pinned: "Pinned",
  threads: "Threads",
  snoozed: "Snoozed",
  settled: "Settled",
};

/** The folds `PREF.folded` keeps (a project's folder), in one array that never changes identity. */
const NO_FOLDS: string[] = [];

interface Section {
  id: SectionId;
  label: string;
  items: SessionSummary[];
  /** What a folded section hides: a thread that needs you, else one that works, else one just
   * finished — and nothing for Snoozed (`state/sidebarRows.ts` `hiddenKind`). */
  hidden?: HiddenKind;
  /** Threads, split by project when there are several, and by machine when one is paired. */
  projects?: ProjectGroup[];
}

const NO_MARKS: Record<string, ThreadStatus> = {};

/** Nothing picked: one set, so clearing an empty selection never re-renders the list. */
const NO_PICKS: ReadonlySet<string> = new Set();

/** Where one thread lands in the sidebar, and whether the user or engine marked it Settled. */
export interface SidebarThreadPlacement {
  section: SectionId;
  markedSettled: boolean;
}

export interface SidebarPlacementInput {
  session: Pick<SessionSummary, "id" | "status" | "updatedAt">;
  marks: Readonly<Record<string, ThreadStatus>>;
  settledKids: ReadonlySet<string>;
  pinned: boolean;
  snoozed: boolean;
  needs: boolean;
  working: boolean;
  waiting: boolean;
  fresh: boolean;
  layout: SidebarLayout;
  isIdle: ReturnType<typeof sidebarIdle>;
  now: number;
  settleMs: number;
}

/** The section one thread goes to, and whether it reached Settled by a mark rather than by idleness. */
export function placeSidebarThread(input: SidebarPlacementInput): SidebarThreadPlacement {
  const { session } = input;
  const listed = session.status === "done" || session.status === "review" ? session.status : "idle";
  const status = input.marks[session.id] ?? listed;
  const markedSettled = status === "done" || (input.settledKids.has(session.id) && !input.snoozed);
  const section = placeThread({
    pinned: input.pinned,
    settled: markedSettled,
    aged: status !== "review" && input.isIdle(session, input.now, input.settleMs),
    snoozed: input.snoozed,
    needs: input.needs,
    working: input.working,
    waiting: input.waiting,
    fresh: input.fresh,
    layout: input.layout,
  });
  return { section, markedSettled };
}

/** The shelves' fold state: a stored choice wins; with none, Settled opens only while Threads has no
 * rows and idleness moved threads there. */
export function sidebarShelfOpen(
  stored: { working: boolean | undefined; snoozed: boolean | undefined; settled: boolean | undefined },
  hasIdleSettled: boolean,
  activeThreads: number,
): Record<ShelfId, boolean> {
  return {
    working: shelfOpen("working", stored.working),
    snoozed: shelfOpen("snoozed", stored.snoozed),
    settled: shelfOpen("settled", stored.settled, activeThreads === 0 && hasIdleSettled),
  };
}

export function Sidebar({ sidebarWidth }: { sidebarWidth: ReturnType<typeof useSidebarWidth> }) {
  const mac = appPlatform() === "mac";
  const listedSessions = useApp((s) => s.sessions);
  const movingFolders = useMovingMachineFolders();
  // A scheduled job's run lives in the Scheduled Jobs view, never in the thread list.
  const jobRuns = useLoopThreads((s) => s.runs);
  const sessions = useMemo(
    () => projectMovingFolders(listedSessions, movingFolders).filter((s) => !isJobRunThread(s, jobRuns)),
    [listedSessions, jobRuns, movingFolders],
  );
  // The list stops at a page cap: a parent older than its oldest thread is past it, not gone.
  const sessionsCapped = useApp((s) => s.sessionsCapped);
  const listedSince = useMemo(
    () =>
      listedSinceOf(
        listedSessions.filter((s) => !s.host).map((s) => s.id),
        sessionsCapped,
      ),
    [listedSessions, sessionsCapped],
  );
  // Paired computers' threads are rows of the one list, each tagged with where it runs.
  const machines = useMachines((s) => s.machines);
  const pending = useApp((s) => s.pendingSetup);
  const settingsOpen = useApp((s) => s.settings !== null);
  const backgroundSetups = useApp((s) => s.backgroundSetups);
  const pendingById = useMemo(
    () => ({ ...backgroundSetups, ...(pending ? { [pending.id]: pending } : {}) }),
    [backgroundSetups, pending],
  );
  // Loading until this computer's list is in; a restart keeps the rows it already shows.
  const listing = useApp((s) => !sessionsListed(s.engine) && !s.sessions.length);
  const selectedId = useApp((s) => s.selectedId);
  const pageOpen = useApp((s) => showsPage(s.view));
  // Which threads need you or work, as a string so a streamed chunk does not change it.
  const flags = useApp((s) =>
    Object.values(s.threads)
      .map((t) => (t.permissions.length ? `${t.id}:n` : isRunning(t) ? `${t.id}:w` : ""))
      .join(" "),
  );
  // When each request reached the app and each running turn started, as one string for the same
  // reason: the Threads list and the Working shelf order by them (state/sidebarRows.ts `sortSection`).
  const clocked = useApp((s) =>
    Object.values(s.threads)
      .flatMap((t) => {
        const asked = t.permissions[0]?.at;
        const sent = t.turn?.startedAt;
        return asked === undefined && sent === undefined ? [] : [`${t.id}:${asked ?? ""}:${sent ?? ""}`];
      })
      .join(" "),
  );
  const timings = useMemo(() => {
    const askedAt = new Map<string, number>();
    const sentAt = new Map<string, number>();
    for (const row of clocked.split(" ")) {
      if (!row) continue;
      // A thread id never holds a colon: the two times follow the first one.
      const at = row.indexOf(":");
      const id = at < 0 ? row : row.slice(0, at);
      const [asked, sent] = row.slice(at + 1).split(":");
      if (asked) askedAt.set(id, Number(asked));
      if (sent) sentAt.set(id, Number(sent));
    }
    return { askedAt, sentAt };
  }, [clocked]);
  const marks = useApp((s) => s.statusMarks ?? NO_MARKS);
  const motionThreads = useMemo(() => {
    const threads = new Map<string, boolean>();
    for (const session of sessions) {
      threads.set(session.id, (marks[session.id] ?? session.status) === "done");
    }
    return threads;
  }, [marks, sessions]);
  const finished = useApp((s) => s.finished);
  const failed = useApp((s) => s.failed);
  const projectCwd = useApp((s) => s.projectCwd);
  const hidden = useApp((s) => s.sidebarHidden);
  const shortcuts = useApp((s) => s.shortcuts);
  // The row marks' keys, from the same table: they follow a remap and show on the row's tooltips.
  const pinKey = useShortcutHint("pin-thread");
  const settleKey = useShortcutHint("settle-thread");
  const pinned = useApp((s) => s.pinned);
  const pinnedSet = useMemo(() => new Set(pinned), [pinned]);
  // The order each section draws its rows in, as the user arranged it (state/sidebarOrder.ts).
  const layout = useApp((s) => s.sidebarOrder);
  // Each thread's branch's pull request, from the projects' one read (state/pulls.ts).
  const pullsOn = useApp((s) => !!s.agent?.pullRequests);
  // The cache's version: a landed read re-renders the rows that read it.
  useSyncExternalStore(subscribePulls, pullsVersion);
  // By state, with the project on each row; grouping by project is an option.
  // The view options are changed from ⌘K (ui/CommandPalette.tsx), so they are shared, not local.
  const folders = useFolders();
  const [byProject] = usePref(PREF.groupByProject, false);
  const custom = folders.some((folder) => folder.key !== "unassigned");
  // Running work leads the one Threads list, or folds into a shelf at its foot with the preference
  // off: the layout the sidebar had before it put running work first (state/sidebarRows.ts
  // `SidebarLayout`).
  const [showWorking] = usePref(PREF.workingSection, true);
  // One line per thread, or the detailed row (Settings › Appearance, ⌘K).
  const compact = useSidebarDensity()[0] === "compact";
  const layoutMode: SidebarLayout = showWorking ? "top" : "shelf";
  const snoozed = useApp((s) => s.snoozed);
  useEffect(() => {
    wakeSnoozed();
    const t = setInterval(() => wakeSnoozed(), 15_000);
    return () => clearInterval(t);
  }, []);
  const [onlyProject] = usePref(PREF.onlyProject, false);
  const [toolbarOn] = usePref(PREF.toolbar, true);
  const [sort] = useSidebarSort();
  const [settleDays] = usePref<number>(PREF.settleAfterDays, SETTLE_AFTER_DEFAULT_DAYS);
  const settleMs = settleAfterMs(settleAfterDays(settleDays));
  // The projects folded under "group by project" (`project:<path>`); the shelves keep their own.
  const [foldedRaw, setFolded] = usePref<string[]>(PREF.folded, NO_FOLDS);
  const folded = Array.isArray(foldedRaw) ? foldedRaw : NO_FOLDS;
  // A section header never folds, so a `working` or `threads` entry an older release stored would
  // shut a list with no control to open it. Drop everything but a project's folder once, on mount.
  useEffect(() => {
    const kept = cleanFolds(folded);
    if (kept.length !== folded.length) setFolded(kept);
  }, [folded, setFolded]);
  // Each shelf's open state is its own: `undefined` until chosen, so it takes the shelf's default
  // (Working open, Snoozed shut, Settled shut unless idleness emptied Threads).
  const [workingStored, setWorkingStored] = usePref<boolean | undefined>(shelfKey("working"), undefined);
  const [snoozedStored, setSnoozedStored] = usePref<boolean | undefined>(shelfKey("snoozed"), undefined);
  const [settledStored, setSettledStored] = usePref<boolean | undefined>(shelfKey("settled"), undefined);
  // The groups of child rows are gone, and with them the folds older releases kept open: drop
  // the record once, so a stale preference does not sit in localStorage for ever.
  useEffect(() => {
    writeStorage("rustcode.sidebar.childrenOpen", null);
  }, []);
  const [width, setWidth] = sidebarWidth;
  const [resizing, setResizing] = useState(false);
  // Hiding or showing the sidebar glides its slot's width (`.rc-sidebar-slot`), like the right
  // panel docking: the card beside it narrows with it, so the centred chat moves half as far and
  // never re-centres in one frame (docs/design.md › Motion). A drag commits its width unanimated.
  const slot = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Folders dragged from the file manager onto the sidebar become projects (issue 3608). The drag
  // is the window's, not the list's: a thread row being reordered is a pointer drag inside the
  // page and never reaches here, and a drag elsewhere stays the composer's attachment.
  const [folderDrop, setFolderDrop] = useState(false);
  useEffect(() => {
    let stop: (() => void) | undefined;
    let live = true;
    void onFileDrop((event) => {
      const over = overFolderDrop(event.position);
      setFolderDrop(event.type === "over" && over);
      if (event.type === "drop" && over && event.paths.length) void addDroppedFolders(event.paths);
    }).then((unlisten) => {
      if (live) stop = unlisten;
      else unlisten();
    });
    return () => {
      live = false;
      stop?.();
    };
  }, []);
  const dragging = useRef(false);
  const now = useClock();
  // design-lint: allow (mask alpha, not a colour)
  const fade = "linear-gradient(to bottom, #000 calc(100% - 12px), transparent)";

  const [hiddenFolders] = usePref<string[]>(PREF.hiddenFolders, NO_FOLDS);
  const [showHidden] = usePref(PREF.showHidden, false);
  const shownThreads = useShownThreads(sessions);
  const visibility = useVisibility();
  const scope = useMemo(
    () =>
      sidebarScope(
        sessions,
        showHidden ? sessions : shownThreads,
        selectedId,
        onlyProject ? projectCwd : null,
        visibility,
        machines.map((m) => m.id),
      ),
    [sessions, showHidden, shownThreads, selectedId, onlyProject, projectCwd, visibility, machines],
  );
  const { filtered } = scope;
  const listFailed = useMachines((s) => s.listFailed);
  const machineError = useMachines((s) => s.error);
  const unavailable = !!machineError || machines.some((m) => listFailed[m.id] || m.state !== "connected");
  const search = useSidebarSearch(filtered);
  const searched = search.results;
  const filteredIds = useMemo(() => filtered.map((s) => s.id), [filtered]);
  const waitingMap = useWaitingMap(filteredIds);

  const links = useApp((s) => s.links.links);
  const messaged = useApp((s) => s.messaged);
  // Where a thread an agent started goes: under the thread that started it, and nowhere else
  // (state/topLevel.ts) — the parent survives link pruning in the thread's own metadata. Every
  // session is asked, not the filtered list: a project filter or a search changes what is drawn,
  // never who a thread belongs to.
  const ownerOf = useMemo(() => {
    const known = new Set(sessions.map((s) => s.id));
    const parentOf = new Map<string, string>();
    for (const s of sessions) {
      const placement = topLevel(
        {
          id: s.id,
          pinned: pinnedSet.has(s.id),
          messaged: messaged[s.id] !== undefined,
          parent: s.parent,
        },
        links,
        known,
        s.host ? undefined : listedSince,
      );
      const parent = parentOfThread(s, links);
      if (placement === "nested" && parent) parentOf.set(s.id, parent);
    }
    return parentOf;
  }, [sessions, links, pinnedSet, messaged, listedSince]);
  const byId = useMemo(() => new Map(sessions.map((s) => [s.id, s] as const)), [sessions]);
  // Every delegated thread's state, as its parent's stack reads it: one string, so a streamed
  // chunk that changes nothing about them does not redraw the list.
  const childStates = useApp((s) => {
    // A child reads by the same live state its own row and the delegate tree use: a link a restart
    // marked interrupted says nothing when its thread kept working (`state/host.ts` `stateOf`).
    const linked = new Map(s.links.links.filter((l) => l.started).map((l) => [l.target, l] as const));
    return sessions
      .map((c) => {
        if (!ownerOf.has(c.id)) return "";
        const link = linked.get(c.id);
        const info = childInfo(c.id, {
          status: statusOf(s, c.id),
          link: link ? stateOf(s, link) : undefined,
          failed: !!s.failed[c.id],
        });
        return `${info.id}:${info.state}`;
      })
      .join(" ");
  });
  const infos = useMemo(() => {
    const by = new Map<string, ChildInfo>();
    for (const part of childStates.split(" ")) {
      const [id, state] = part.split(":");
      if (id) by.set(id, { id, state: state as ChildInfo["state"] });
    }
    return by;
  }, [childStates]);
  const settledKids = useMemo(() => settledDelegates(ownerOf, byId, infos), [ownerOf, byId, infos]);
  const liveOwnerOf = useMemo(() => ownersWithout(ownerOf, settledKids), [ownerOf, settledKids]);
  // A delegate started from another project, with the list filtered to its own: its parent's row is
  // not drawn, so it takes a row of its own here, marked with where it came from, rather than
  // vanishing from the project it works in (state/delegateOrigin.ts). With no filter its parent
  // is drawn and it nests there, never twice in one list.
  const detached = useMemo(
    () =>
      detachedDelegates(
        new Set(filtered.map((s) => s.id)),
        liveOwnerOf,
        new Set(listedSessions.map((s) => s.id)),
      ),
    [filtered, liveOwnerOf, listedSessions],
  );
  // The parents the list draws its rows under: every nested thread's, but a detached one's.
  const parentOf = useMemo(() => {
    if (!detached.size) return liveOwnerOf;
    const next = new Map(liveOwnerOf);
    for (const id of detached) next.delete(id);
    return next;
  }, [liveOwnerOf, detached]);
  // A row with no parent row above it says which thread it came from, and that thread's project
  // when it is another one: a search result, a delegate started from another project, or the open
  // delegate whose parent the filter left out. One object per thread, so the memoized rows keep it.
  const origins = useMemo(() => {
    const out = new Map<string, DelegateOrigin>();
    for (const s of filtered) {
      const above = ownerOf.get(s.id);
      if (!above) continue;
      out.set(s.id, originFrom(s, above, byId.get(above), s.parent?.title?.trim()));
    }
    return out;
  }, [filtered, ownerOf, byId]);
  // The threads with a row of their own, before the open delegate's chain is drawn under its parent.
  const topRows = useMemo(
    () => new Set(filtered.filter((s) => !parentOf.has(s.id)).map((s) => s.id)),
    [filtered, parentOf],
  );
  const chain = useMemo(() => openChain(selectedId, parentOf, topRows), [selectedId, parentOf, topRows]);
  const openRoot = chain.at(-1)?.parent;
  // A nested thread the filter left with no drawn row above it: it keeps a row of its own rather
  // than going missing, saying which thread it belongs under.
  const orphanOpen =
    selectedId && parentOf.has(selectedId) && !chain.length && filtered.some((s) => s.id === selectedId)
      ? selectedId
      : undefined;
  // A parent still shows the delegates it started in another project, nested as usual.
  const kin = sessions;
  const childrenByParent = useMemo(() => {
    const map: Record<string, SessionSummary[]> = {};
    for (const s of kin) {
      const parent = parentOf.get(s.id);
      if (parent) map[parent] = [...(map[parent] ?? []), s];
    }
    // Ids, so a list that reorders on an update does not reorder the stack's icons.
    for (const list of Object.values(map)) list.sort((a, b) => a.id.localeCompare(b.id));
    return map;
  }, [kin, parentOf]);

  // The projects whose branches a pull request could name: a thread in a worktree has one to look
  // up, and its pulls live in the repository the worktree came from.
  const branchProjects = useMemo(
    () =>
      projectFolders(
        sessions
          .filter((s) => !s.host && (s.worktree?.branch || linkedPullNumber(s.id) !== undefined))
          .map((s) => s.worktree?.repo || s.cwd),
      ),
    [sessions],
  );
  // One read per project, a moment after the list settles: `gh` is slow, and a row is not worth it.
  useEffect(() => {
    if (!pullsOn || !branchProjects.length) return;
    const t = setTimeout(() => branchProjects.forEach(loadPulls), 400);
    return () => clearTimeout(t);
  }, [pullsOn, branchProjects]);
  // Each listed thread's own pull request. The cache keeps the objects, so a row whose branch has
  // no pull request gets nothing new to render, and one that has keeps the same object.
  const pullOf = (session: SessionSummary) => {
    const pulls = cachedPulls(session.worktree?.repo || session.cwd);
    return (
      pullForBranch(pulls, session.worktree?.branch) ?? pullForNumber(pulls, linkedPullNumber(session.id))
    );
  };

  const isIdle = useMemo(() => sidebarIdle(threadSeenAt(), selectedId), [selectedId]);
  const { sections, seenOrder, hasIdleSettled, activeThreads } = useMemo(() => {
    const seenOrder: SidebarOrder = {};
    let hasIdleSettled = false;
    const flagged = new Set(flags.split(" "));
    const isFresh = (id: string) => !!finished[id];
    // A thread that waits on work it handed out is drawn with the ones that run, so it is not lost
    // among the idle rows. The shelf layout keeps today's list, where it stays in Threads.
    const works = (id: string) =>
      setupInProgress(pendingById[id] ?? null) ||
      flagged.has(`${id}:w`) ||
      (layoutMode === "top" && waitingMap.has(id));
    const placed: Record<SectionId, SessionSummary[]> = {
      working: [],
      pinned: [],
      threads: [],
      snoozed: [],
      settled: [],
    };
    for (const setup of Object.values(pendingById)) {
      if (onlyProject && projectCwd && setup.cwd !== projectCwd && setup.worktree?.repo !== projectCwd) {
        continue;
      }
      placed[placeSetup(setup, layoutMode)].push(pendingSummary(setup));
    }
    for (const s of filtered) {
      // A delegated thread has no row of its own, unless the filter left the open one with no row
      // to hang under (`orphanOpen`).
      if (parentOf.has(s.id) && s.id !== orphanOpen) continue;
      const { section, markedSettled } = placeSidebarThread({
        session: s,
        marks,
        settledKids,
        pinned: pinnedSet.has(s.id),
        snoozed: !!snoozed[s.id],
        needs: flagged.has(`${s.id}:n`),
        working: flagged.has(`${s.id}:w`),
        waiting: works(s.id),
        fresh: isFresh(s.id),
        layout: layoutMode,
        isIdle,
        now,
        settleMs,
      });
      if (section === "settled" && !markedSettled) hasIdleSettled = true;
      placed[section].push(s);
    }
    const { threads: active } = placed;
    // What a slot in the list reads of one thread when the user has not arranged it: the marks the
    // app already keeps, never a running clock, so no section reorders as a turn streams.
    const pinAt = new Map(pinned.map((id, at) => [id, at] as const));
    const keyOf = (s: SessionSummary): OrderKey => ({
      sentAt: timings.sentAt.get(s.id) ?? s.updatedAt,
      askedAt: timings.askedAt.get(s.id),
      backAt: Math.max(s.updatedAt ?? 0, finished[s.id] ?? 0, failed[s.id] ?? 0),
      unseen: !!(finished[s.id] || failed[s.id]),
      pinRank: pinAt.get(s.id),
      wakeAt: snoozed[s.id],
      running: works(s.id),
      needs: flagged.has(`${s.id}:n`),
      title: s.title || "New thread",
    });
    const created = (s: SessionSummary) => threadCreatedAt(splitThreadKey(s.id).id) ?? s.updatedAt ?? 0;
    const arranged = (id: SectionId, items: SessionSummary[], project?: string) => {
      const key = sectionOrderKey(id, project);
      const ordered =
        id === "threads"
          ? [...items].sort((a, b) => created(b) - created(a) || a.id.localeCompare(b.id))
          : sortSection(id, items, keyOf);
      seenOrder[key] = ordered.filter((s) => !pendingById[s.id]).map((s) => s.id);
      if (sort !== "manual" && id === "threads") return sortSection(id, items, keyOf, sort);
      return [
        ...ordered.filter((s) => pendingById[s.id]),
        ...applyOrder(
          ordered.filter((s) => !pendingById[s.id]),
          rememberOrder(layout[key], seenOrder[key], true),
        ),
      ];
    };
    const all: Section[] = sectionsOf(layoutMode).map((id) => ({
      id,
      label: LABELS[id],
      items: arranged(id, placed[id]),
    }));
    if (custom || byProject) {
      const threads = all.find((g) => g.id === "threads")!;
      const pinned = all.find((g) => g.id === "pinned")!;
      const effective = byProject ? folders : projectFoldersForThreads(folders, threads.items);
      const groups = groupSections(effective, threads.items, pinned.items, sort === "manual");
      if (byProject) {
        const { groups: manual, projects, loose } = projectRows(groups.active, folders);
        for (const project of projects) {
          if (project.project) project.label = projectLabel(project.project);
          project.items = arranged("threads", project.items, project.key);
        }
        const named = byProjectName(projects).map((p) => ({ ...p, id: p.key }));
        seenOrder.projects = named.map((p) => p.id);
        threads.projects = [...manual, ...applyOrder(named, layout.projects), loose];
      } else threads.projects = groups.active;
      threads.items = groups.threads;
      pinned.items = groups.pinnedItems;
      if (custom) pinned.projects = groups.pinned;
    }
    for (const g of all) {
      // A Snoozed shelf advertises nothing: what its rows did while asleep is not news
      // (state/sidebarRows.ts `hiddenKind`).
      g.hidden = hiddenKind(
        g.id,
        g.items.map((x) => ({
          needs: flagged.has(`${x.id}:n`),
          working: works(x.id),
          unseen: isFresh(x.id) && !settledKids.has(x.id),
        })),
      );
    }
    return {
      sections: all.filter((g) => g.id === "threads" || g.items.length),
      seenOrder,
      hasIdleSettled,
      activeThreads: active.length,
    };
  }, [
    filtered,
    flags,
    waitingMap,
    timings,
    marks,
    finished,
    failed,
    pinned,
    pinnedSet,
    parentOf,
    settledKids,
    custom,
    folders,
    byProject,
    now,
    snoozed,
    layoutMode,
    pendingById,
    onlyProject,
    projectCwd,
    orphanOpen,
    layout,
    sort,
    settleMs,
    isIdle,
  ]);

  useEffect(() => rememberSidebarOrder(seenOrder), [seenOrder]);

  // The first shelf starts the foot of the list.
  const firstShelf = sections.find((g) => isShelf(g.id, layoutMode))?.id;
  // Every shelf folds on its own header, and the choice is kept per shelf. The sections above them
  // are the list itself and never fold; a project's folder folds with `folded`.
  const shelfIsOpen: Record<ShelfId, boolean> = sidebarShelfOpen(
    { working: workingStored, snoozed: snoozedStored, settled: settledStored },
    hasIdleSettled,
    activeThreads,
  );
  // Only a shelf and a project's folder fold. A section header never does,
  // whatever `folded` holds, so an id an older release stored can never shut a list with no control
  // to open it.
  const isOpen = (id: string) => {
    if (isShelf(id, layoutMode)) return shelfIsOpen[id];
    if (id.startsWith("project:")) return !folded.includes(id);
    return true;
  };
  const toggleProject = useProjectFolds(
    folders,
    sections.find((g) => g.id === "threads")?.projects,
    openRoot ?? selectedId ?? pending?.id,
    folded,
    setFolded,
  );
  const toggle = (id: string, shift = false) => {
    if (id === "working") setWorkingStored((prev) => !shelfOpen("working", prev));
    else if (id === "snoozed") setSnoozedStored((prev) => !shelfOpen("snoozed", prev));
    else if (id === "settled")
      setSettledStored((prev) => !shelfOpen("settled", prev, activeThreads === 0 && hasIdleSettled));
    else toggleProject(id, shift);
  };
  const settledScope = onlyProject ? (projectCwd ?? "") : "";
  const [settledTail, setSettledTail] = useState({ scope: settledScope, count: SHELF_FIRST });
  const settledLimit = settledTail.scope === settledScope ? settledTail.count : SHELF_FIRST;
  const keptRow = pageOpen ? null : (openRoot ?? selectedId ?? pending?.id);
  const { working: workingOpen, snoozed: snoozedOpen, settled: settledOpen } = shelfIsOpen;
  const drawnRows = useCallback(
    (section: Section) => {
      if (!isShelf(section.id, layoutMode)) return section.items;
      return shelfRows(section.items, {
        open: { working: workingOpen, snoozed: snoozedOpen, settled: settledOpen }[section.id],
        limit: section.id === "settled" ? settledLimit : undefined,
        keep: keptRow,
      });
    },
    [workingOpen, snoozedOpen, settledOpen, settledLimit, keptRow, layoutMode],
  );

  // Which list each drawn row arranges, and the rows drawn in it: a drag and ⌥↑/↓ both move a row
  // inside the one list it was drawn in — a section, or one project's run of rows under its heading
  // — and nowhere else (state/sidebarOrder.ts `reorder`).
  const homes = useMemo(() => {
    const homes = new Map<string, DragHome>();
    // Only threads with a session: the row a message shows before the engine has it is not one to
    // arrange, and it leaves the list as soon as the session exists.
    const add = (key: string, items: SessionSummary[], fixed: boolean) => {
      const ids = items.map((s) => s.id).filter((id) => byId.has(id));
      for (const id of ids) homes.set(id, { key, ids, fixed });
    };
    for (const section of sections) {
      const fixed = section.id === "threads" && sort !== "manual";
      const items = drawnRows(section);
      if (section.projects) {
        for (const p of dragGroups(section.projects)) add(sectionOrderKey(section.id, p.key), p.items, fixed);
      } else add(section.id, items, fixed);
    }
    return homes;
  }, [byId, sections, drawnRows, sort]);

  // ⌥↑/↓ on a focused row takes it one place up or down the list it is drawn in, and keeps the
  // keyboard on it: the row is the same element, moved (ui/Sidebar.tsx `onListKey`).
  const moveRow = (id: string, delta: number) => {
    const home = homes.get(id);
    if (!home || home.fixed) return;
    const next = moveBy(folderOrderKey(home.key) ? home.ids : (layout[home.key] ?? []), home.ids, id, delta);
    if (next) orderRows(home.key, next);
  };

  // What is picked, and which row the keyboard is on, belong to the sidebar while it is drawn:
  // nothing outside it reads them, and a thread that leaves the list leaves the selection.
  const [picked, setPicked] = useState<ReadonlySet<string>>(NO_PICKS);
  const [activeId, setActiveId] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const list = useRef<HTMLElement>(null);
  const mode = byProject ? "projects" : custom ? "folders" : "flat";
  const { orderRows, drag, projectDrag } = useFolderDrag(list, homes, !!searched, sections, mode, layout);
  const dragHome = drag.draggedId ? homes.get(drag.draggedId)?.key : undefined;
  // The forks, side chats and delegates below a row, drawn as indented rows so a thread that handed
  // out work shows it without being opened. Capped to the newest few, with a "+N more" row that
  // opens the rest; the row holding the open thread shows all, so the open one is always drawn.
  const [allBranches, setAllBranches] = useState<ReadonlySet<string>>(new Set());
  const branchesUnder = useCallback(
    (rootId: string) =>
      branchRows(
        rootId,
        (id) => childrenByParent[id] ?? [],
        detached,
        allBranches.has(rootId) || rootId === openRoot ? Number.POSITIVE_INFINITY : MAX_BRANCH_ROWS,
      ),
    [childrenByParent, detached, allBranches, openRoot],
  );

  // A row's stack: every descendant that works or waits on the user, grandchildren flattened,
  // in a stable order so an update that changes no state does not move the icons. A finished or
  // failed delegate adds nothing: the stack is work under way, not the tree's history.
  const stacks = useMemo(() => {
    const out = new Map<string, StackAgent[]>();
    // A nested thread's start time is its link's: the row says how long it has run, and
    // the mark's kind says it is a thread to open, not a subagent inside this one.
    const linkOf = new Map(links.filter((l) => l.started).map((l) => [l.target, l] as const));
    const gather = (parentId: string): StackAgent[] => {
      const found: StackAgent[] = [];
      const walk = (id: string) => {
        for (const child of childrenByParent[id] ?? []) {
          const info = infos.get(child.id);
          if (info && (info.state === "needs" || info.state === "working"))
            found.push({
              id: child.id,
              state: info.state,
              kind: "thread",
              harness: child.harness,
              label: child.title || "New thread",
              // A delegate on another machine says where it runs on this row's stack: the
              // mark a parent shows and the tip it opens both name the machine.
              ...(child.host
                ? { machine: machines.find((m) => m.id === child.host)?.name ?? child.host }
                : {}),
              since: linkOf.get(child.id)?.createdAt,
            });
          walk(child.id);
        }
      };
      walk(parentId);
      return found;
    };
    for (const s of filtered) {
      if (parentOf.has(s.id)) continue;
      const agents = gather(s.id);
      if (agents.length) out.set(s.id, agents);
    }
    return out;
  }, [childrenByParent, filtered, infos, links, machines, parentOf]);

  const order = useMemo<OrderSection[]>(() => {
    if (searched) return [{ id: "search", rows: searched.map((s) => ({ id: s.id })) }];
    // A row's nested rows come next: ↑ ↓ and the tab stop reach them, because the list draws them.
    const toOrder = (items: SessionSummary[]): OrderRow[] => {
      const rows: OrderRow[] = [];
      for (const s of items) {
        rows.push({ id: s.id });
        for (const kid of branchesUnder(s.id).rows) rows.push({ id: kid.session.id });
      }
      return rows;
    };
    return sections.map((section) =>
      section.projects
        ? {
            id: section.id,
            groups: section.projects.map((p) => ({
              key: p.key,
              rows: folded.includes(`project:${p.key}`) ? [] : toOrder(p.items),
            })),
          }
        : {
            id: section.id,
            rows: toOrder(drawnRows(section)),
          },
    );
  }, [searched, branchesUnder, folded, sections, drawnRows]);
  const orderIds = useMemo(() => visibleRows(order), [order]);

  // The row the keyboard is on: where it was left, else the open thread, else the first row. A
  // delegated thread has no row, so the open one lands on its parent, which is the row kept lit
  // as its context (state/sidebarRows.ts).
  const contextSelected = contextRow(selectedId, orderIds, parentOf);
  const currentId =
    activeId && orderIds.includes(activeId) ? activeId : (contextSelected ?? orderIds[0] ?? null);

  useEffect(() => {
    setPicked((prev) => (prev.size ? keepListed(prev, orderIds.map(rowIdOf)) : prev));
  }, [orderIds]);

  const pickedSessions = useMemo(() => listedPicks(sessions, picked), [sessions, picked]);
  const allPickedPinned = pickedSessions.length > 0 && pickedSessions.every((s) => pinnedSet.has(s.id));
  // Whether any or every picked thread is settled, read from the same list the bar acts on.
  // Unsettle moves only the settled ones, so a Review mark on the rest of the selection stays.
  const pickedSettled = useApp((s) =>
    listedPicks(s.sessions, picked).some((x) => statusOf(s, x.id) === "done"),
  );
  const allPickedSettled = useApp((s) => {
    const picks = listedPicks(s.sessions, picked);
    return picks.length > 0 && picks.every((x) => statusOf(s, x.id) === "done");
  });
  const clearSelection = useCallback(() => setPicked(NO_PICKS), []);
  const focusRow = (id: string) => {
    const row = list.current?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`);
    row?.focus();
    return !!row;
  };

  // P pins and D settles the rows the keyboard acts on: a multi-selection when there is one, else
  // the row the keyboard is on. Both are the calls the hover actions and the selection bar make,
  // so a mark means the same thing wherever it is asked for, and both offer the same toast.
  const markRows = (command: string, focused: string) => {
    // The pending row has no thread yet: there is nothing to pin or settle, as a click and the
    // row's own menu already know.
    if (pendingById[focused]) return;
    const ids = pickedSessions.length > 1 ? pickedSessions.map((s) => s.id) : [rowIdOf(focused)];
    if (command === "pin-thread") {
      // The same rule as the selection bar's button: unpin when every row is pinned, else pin.
      const wasPinned = ids.filter((id) => pinned.includes(id));
      const on = wasPinned.length !== ids.length;
      setPinned(ids, on);
      const title = byId.get(ids[0]!)?.title || "New thread";
      toast(
        ids.length > 1
          ? `${on ? "Pinned" : "Unpinned"} ${ids.length} threads`
          : `${on ? "Pinned" : "Unpinned"} "${title}"`,
        "info",
        {
          // Each row goes back the way it was, however mixed the selection was.
          action: {
            label: "Undo",
            run: () => {
              const rest = ids.filter((id) => !wasPinned.includes(id));
              if (wasPinned.length) setPinned(wasPinned, true);
              if (rest.length) setPinned(rest, false);
            },
          },
        },
      );
    } else if (command === "settle-thread") {
      const state = useApp.getState();
      // D settles; on threads already settled it puts them back, like the row's own button.
      if (ids.every((id) => statusOf(state, id) === "done")) unsettleThreads(ids);
      else settleThreads(ids);
    } else return;
    // A mark can move the row to another section, where it is drawn anew: keep the keyboard on it.
    // D also takes a row out of the list itself, folding it into the shut Settled shelf, and the
    // row then unmounts with the keyboard on it, which leaves focus on <body>. So read the rows
    // beside it first, while the list still draws them, and let the row that took its place take
    // the keyboard when the mark's row is gone: the next one, else the one before.
    const at = orderIds.indexOf(focused);
    const beside = at < 0 ? [] : [...orderIds.slice(at + 1), ...orderIds.slice(0, at).reverse()];
    setActiveId(focused);
    setTimeout(() => {
      const on = [focused, ...beside].find((id) => focusRow(id));
      if (on && on !== focused) setActiveId(on);
    }, 0);
  };

  // ↑ ↓ ⏎ Esc over the rows, and P/D to mark the row the keyboard is on; a section or group
  // control keeps its own keys, and a field inside the list (the rename box) keeps every key.
  const onListKey = (e: React.KeyboardEvent) => {
    if (isImeEvent(e)) return;
    const target = e.target as HTMLElement | null;
    const editable = !!target?.closest("input, textarea, [contenteditable]");
    // ⌥↑/↓ arranges the row the keyboard is on in the list it is drawn in — the settings list's own
    // gesture (ui/HeaderButtonsSetting.tsx) — so the order is reachable without a pointer. A field
    // inside the list keeps every key.
    if (!editable && e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      if (!target?.closest("[data-row-id]") || !currentId) return;
      e.preventDefault();
      // The copy under a parent has no place of its own in a list to arrange.
      if (!isNestedKey(currentId)) moveRow(currentId, e.key === "ArrowUp" ? -1 : 1);
      return;
    }
    const action = rowKeyAction({
      key: e.key,
      metaKey: e.metaKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      editable,
    });
    // The list's marking keys never fire from the window (lib/keys.ts): they are read here, where
    // a row has the keyboard, so typing one into any field stays typing. A key held down repeats,
    // and a repeated P or D would mark and unmark the row in turns: only the first press counts.
    const mark = editable || e.repeat ? null : listCommandFor(shortcuts, e);
    if (!action && !mark) return;
    if (action?.kind === "clear") {
      e.preventDefault();
      clearSelection();
      return;
    }
    if (!target?.closest("[data-row-id]")) return;
    e.preventDefault();
    if (mark) {
      if (currentId) markRows(mark, currentId);
      return;
    }
    if (action?.kind === "open") {
      if (currentId) {
        selectThread(rowIdOf(currentId));
        if (search.results) search.finish();
      }
      clearSelection();
      return;
    }
    if (action?.kind !== "move") return;
    const to = nextRow(orderIds, currentId, action.delta);
    if (!to) return;
    setActiveId(to);
    focusRow(to);
  };

  const onListFocus = (e: React.FocusEvent) => {
    const id = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-row-id]")?.dataset.rowId;
    if (id) setActiveId(id);
  };

  // ⌘-click toggles a row, ⇧-click takes the range from the last row clicked, and a plain click
  // opens the thread and lets the selection go (the row's own onClick does the opening).
  const onListClick = (e: React.MouseEvent) => {
    const key = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-row-id]")?.dataset.rowId;
    if (!key) return;
    // What is picked is the thread, whichever of its rows was clicked; the keyboard and the range
    // anchor stay on the row.
    const id = rowIdOf(key);
    // The pending row has no session to pin, settle or rename: it opens, and never joins a bulk pick.
    if (pendingById[id]) {
      if (primaryModifier(e) || e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
      }
      setActiveId(key);
      anchor.current = key;
      clearSelection();
      return;
    }
    const mod = primaryModifier(e);
    if (!mod && !e.shiftKey) {
      setActiveId(key);
      anchor.current = key;
      clearSelection();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    setActiveId(key);
    if (e.shiftKey) {
      setPicked(new Set(rangeRows(orderIds, anchor.current ?? key, key).map(rowIdOf)));
      return;
    }
    anchor.current = key;
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };

  // The width is dragged from the sidebar's edge and kept in app storage as it goes
  // (`useSidebarWidth`); a double-click on that edge puts the default back.
  const onResize = (e: React.PointerEvent) => {
    dragging.current = true;
    setResizing(true);
    const startX = e.clientX;
    const start = width;
    let latest = width;
    const move = (ev: PointerEvent) => {
      latest = Math.min(MAX, Math.max(MIN, start + ev.clientX - startX));
      if (slot.current) slot.current.style.width = `${latest}px`;
      if (panelRef.current) {
        panelRef.current.style.width = `${latest}px`;
        panelRef.current.style.minWidth = `${latest}px`;
      }
    };
    const up = () => {
      dragging.current = false;
      setResizing(false);
      setWidth(latest);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const rowFor = (
    s: SessionSummary,
    place: { nested?: boolean; depth?: number; parent?: boolean; inProject?: boolean; shelved?: boolean },
  ) => (
    <ThreadRow
      session={s}
      selected={!pageOpen && s.id === selectedId}
      context={!pageOpen && s.id === contextSelected && s.id !== selectedId}
      pinned={pinnedSet.has(s.id)}
      wait={waitingMap.get(s.id)}
      // A row being dragged shows no hover card and takes no pointer.
      dragging={drag.draggedId === s.id}
      pull={pullOf(s)}
      now={now}
      from={place.nested ? undefined : origins.get(s.id)}
      agents={stacks.get(s.id)}
      navActive={s.id === currentId}
      picked={picked.has(s.id)}
      bulk={picked.size > 1 && picked.has(s.id) ? pickedSessions : undefined}
      pinKey={pinKey}
      settleKey={settleKey}
      onClearSelection={clearSelection}
      compact={compact || !!place.nested}
      variant={rowVariant({ nested: false, inProject: false, ...place, compact })}
      depth={place.depth}
      parent={place.parent}
      dim={place.shelved}
    />
  );
  const hasRowsUnder = (id: string) => !search.results && branchesUnder(id).rows.length > 0;
  const rows = (items: SessionSummary[], place: { inProject?: boolean; shelved?: boolean } = {}) => (
    <div className="flex flex-col" style={{ gap: ROW_GAP }}>
      {items.map((s) => (
        <Fragment key={s.id}>
          {pendingById[s.id] ? (
            <PendingRow
              pending={pendingById[s.id]!}
              selected={!pageOpen && !selectedId && pending?.id === s.id}
              navActive={s.id === currentId}
              compact={compact}
              variant={rowVariant({ nested: false, inProject: false, ...place, compact })}
            />
          ) : (
            rowFor(s, { ...place, parent: hasRowsUnder(s.id) })
          )}
          {hasRowsUnder(s.id) && (
            <BranchRows
              under={branchesUnder(s.id)}
              render={(kid, depth, parent) => rowFor(kid, { nested: true, depth, parent })}
              onMore={() => setAllBranches((prev) => new Set(prev).add(s.id))}
              onLess={() =>
                setAllBranches((prev) => {
                  const next = new Set(prev);
                  next.delete(s.id);
                  return next;
                })
              }
            />
          )}
        </Fragment>
      ))}
    </div>
  );

  return (
    <aside
      ref={slot}
      aria-label="Threads"
      data-focus-area="threads"
      // Not clipped: while it slides out of a slot already 0 wide, the column beside it covers it.
      className={cx(
        "relative flex shrink-0 flex-col",
        !hidden && "z-1",
        !settingsOpen && "[--color-fg-muted:color-mix(in_srgb,var(--rc-text-muted)_84%,var(--rc-text))]",
        !resizing && "rc-sidebar-slot",
        hidden && "rc-edge-peek rc-edge-peek-left",
      )}
      style={{ width: hidden ? 0 : width }}
    >
      {hidden && <span aria-hidden className="rc-edge-peek-handle" />}
      <div
        ref={panelRef}
        {...{ [FOLDER_DROP_ATTR]: "" }}
        className={cx(
          "relative flex h-full flex-col transition-[translate] duration-200 ease-snappy",
          hidden ? "rc-edge-peek-surface" : "translate-x-0",
        )}
        style={{ width, minWidth: width }}
      >
        {folderDrop && (
          // The drop target: the whole sidebar, outlined the way the composer outlines a file drop.
          <div
            aria-live="polite"
            className="pointer-events-none absolute inset-2 z-30 flex flex-col items-center justify-center gap-2 rounded-lg bg-accent/10 px-4 text-center text-callout text-fg outline-2 outline-accent outline-dashed"
          >
            <FolderPlus size={18} className="text-accent" />
            Drop folders to add them as projects
          </div>
        )}
        <SidebarTitlebar mac={mac} hidden={hidden} />
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div className="relative flex min-h-0 flex-1 flex-col" inert={settingsOpen} data-glide-group>
            {toolbarOn && <ProjectFilterChip />}
            {custom && !toolbarOn && (
              <div className="flex justify-end px-3">
                <FolderControls />
              </div>
            )}
            {toolbarOn && (
              <div
                aria-hidden={!!drag.draggedId}
                className={cx(
                  "transition-opacity duration-150",
                  drag.draggedId && "pointer-events-none opacity-0",
                )}
              >
                <SidebarSearch
                  query={search.query}
                  onQuery={search.setQuery}
                  history={search.history}
                  clearHistory={search.clearHistory}
                  onDown={() => {
                    const first = orderIds[0];
                    if (first && focusRow(first)) setActiveId(first);
                  }}
                  onOpenFirst={() => {
                    const first = search.results?.[0];
                    if (!first) return;
                    selectThread(first.id);
                    search.finish();
                  }}
                  filtering={onlyProject && !!projectCwd}
                />
              </div>
            )}
            <GroupDialog />
            <DropPreview />
            {drag.draggedId && <ThreadDropActions home={dragHome} />}
            <nav
              ref={list}
              data-focus-default
              // One tab stop for the whole list (the row the keyboard is on), ↑ ↓ through its rows,
              // ⏎ to open and Esc to let the selection go.
              onKeyDown={onListKey}
              onFocus={onListFocus}
              onClickCapture={onListClick}
              // A press on a row is a drag if the pointer moves (ui/sidebarDrag.tsx), and a click if not.
              onPointerDown={(e) => {
                drag.start(e);
                projectDrag.start(e);
              }}
              aria-label="Thread list"
              className="scroll-stable relative min-h-0 flex-1 px-3 pb-2 [contain:layout_style]"
              style={{ maskImage: fade, WebkitMaskImage: fade }}
            >
              <div className="relative flex min-h-full flex-col">
                <GlideHighlight
                  clip
                  radius={SIDEBAR_ROW_RADIUS}
                  hoverFill="bg-fill-subtle"
                  currentFill="bg-fill"
                />
                {scope.otherProjects && <ProjectScope />}
                {listing && <ThreadRowsSkeleton compact={compact} />}
                {search.results && (
                  <section
                    aria-label="Search results"
                    onClick={(e) => {
                      if ((e.target as Element).closest("[data-row-id]")) search.finish();
                    }}
                  >
                    {rows(search.results)}
                    {!search.results.length && (
                      <p role="status" className="px-2 py-6 text-center text-fg-muted text-sub">
                        {unavailable ? "No matches in available threads" : "No threads found"}
                      </p>
                    )}
                  </section>
                )}
                <div className={cx("relative flex flex-1 flex-col", search.results && "hidden")}>
                  {(search.results ? [] : sections).map((section) => {
                    const open = isOpen(section.id);
                    const shelf = isShelf(section.id, layoutMode);
                    return (
                      <Fragment key={section.id}>
                        {section.id === firstShelf && <LooseDropSpace home={dragHome} />}
                        <section
                          className={cx(shelf ? "mt-1" : "mt-3 first:mt-0")}
                          aria-label={section.label}
                          data-shelf={shelf ? section.id : undefined}
                        >
                          {shelf && (
                            <ShelfHeader
                              icon={SHELF_ICONS[section.id as ShelfId]}
                              label={section.label}
                              count={section.items.length}
                              hidden={section.hidden}
                              open={open}
                              onToggle={() => toggle(section.id)}
                            />
                          )}
                          {section.id === "threads" && !listing && !filtered.length && (
                            <div className="px-2 py-3 text-body text-fg-muted">
                              {unavailable
                                ? "No threads available in this view."
                                : onlyProject
                                  ? "No threads in this project yet."
                                  : "No threads yet."}
                            </div>
                          )}
                          <div className={cx(shelf && open && "pt-1 pb-2")}>
                            {section.projects
                              ? section.projects.map((p, index, list) => {
                                  if (p.key === "unassigned" || p.key === "loose-pinned") {
                                    return (
                                      <LooseThreads
                                        mixed={
                                          p.items.length > 0 &&
                                          (index > 0 || (byProject && p.key === "unassigned"))
                                        }
                                        key={p.runKey ?? p.key}
                                        id={p.key}
                                      >
                                        {rows(p.items)}
                                      </LooseThreads>
                                    );
                                  }
                                  const dragging = projectDrag.draggedId === p.key;
                                  const projectOpen = isOpen(`project:${p.key}`);
                                  const manual = !isProjectKey(p.key);
                                  const onNew = manual
                                    ? () => startNewThreadFromContext(p.key)
                                    : p.project
                                      ? () => startFromLatest(p.items, p.project)
                                      : undefined;
                                  return (
                                    <div
                                      key={p.key}
                                      data-project-id={p.key}
                                      data-drop-label={p.label}
                                      className={cx(
                                        !manual && "mb-3",
                                        dragging && "bg-surface shadow-knob ring-1 ring-border",
                                        "relative rounded-lg last:mb-0 data-[drop-into]:bg-surface data-[drop-into]:ring-1 data-[drop-into]:ring-inset data-[drop-into]:ring-accent/40",
                                      )}
                                    >
                                      {byProject &&
                                        custom &&
                                        section.id === "threads" &&
                                        (index === 0 || (!manual && !isProjectKey(list[index - 1]!.key))) && (
                                          <div
                                            className={cx(
                                              "mb-1 px-2 font-medium text-caption text-fg-faint",
                                              manual ? "mt-1" : "mt-3",
                                            )}
                                          >
                                            {manual ? "Groups" : "Projects"}
                                          </div>
                                        )}
                                      <ProjectHeader
                                        label={p.label}
                                        menu={manual && <FolderControls group={p} />}
                                        count={p.items.length}
                                        pullCount={pullsOn ? countOpenPulls(p.items.map(pullOf)) : 0}
                                        hidden={
                                          p.items.some((x) => flags.includes(`${x.id}:n`))
                                            ? "needs"
                                            : p.items.some((x) => flags.includes(`${x.id}:w`))
                                              ? "working"
                                              : p.items.some((x) => !!finished[x.id])
                                                ? "finished"
                                                : undefined
                                        }
                                        open={projectOpen && !dragging}
                                        containsCurrent={
                                          !pageOpen &&
                                          p.items.some((x) => x.id === (chain[0]?.parent ?? selectedId))
                                        }
                                        onToggle={(event) => toggle(`project:${p.key}`, event.shiftKey)}
                                        onNew={onNew}
                                        hiddenHere={hiddenFolders.includes(p.key)}
                                        onHide={
                                          manual ? undefined : (hide) => hideFolderHere(p.key, p.label, hide)
                                        }
                                        dragging={dragging}
                                      />
                                      <Fold open={projectOpen} className={dragging ? "hidden" : "pt-1"}>
                                        {rows(p.items, { inProject: !manual })}
                                      </Fold>
                                    </div>
                                  );
                                })
                              : rows(drawnRows(section), {
                                  shelved: section.id === "snoozed" || section.id === "settled",
                                })}
                            {section.id === "settled" && open && (
                              <ShelfMore
                                left={section.items.length - drawnRows(section).length}
                                onMore={() =>
                                  setSettledTail({ scope: settledScope, count: settledLimit + SHELF_STEP })
                                }
                              />
                            )}
                          </div>
                        </section>
                      </Fragment>
                    );
                  })}
                  {!firstShelf && <LooseDropSpace home={dragHome} />}
                </div>
              </div>
            </nav>
            <SidebarRowMotion
              list={list}
              threads={motionThreads}
              ready={!listing && !hidden && !settingsOpen}
            />
            {pickedSessions.length > 1 && (
              <div className="flex shrink-0 items-center gap-1 px-2 pb-1">
                <span
                  className="min-w-0 flex-1 truncate px-1 font-medium text-caption text-fg-muted tabular"
                  aria-live="polite"
                >
                  {pickedSessions.length} selected
                </span>
                <Pill
                  size="sm"
                  quiet
                  onClick={() => {
                    setPinned(
                      pickedSessions.map((s) => s.id),
                      !allPickedPinned,
                    );
                    clearSelection();
                  }}
                >
                  {allPickedPinned ? "Unpin" : "Pin"}
                </Pill>
                {!allPickedSettled && (
                  <Pill
                    size="sm"
                    quiet
                    onClick={() => {
                      settleThreads(pickedSessions.map((s) => s.id));
                      clearSelection();
                    }}
                  >
                    Settle
                  </Pill>
                )}
                {pickedSettled && (
                  <Pill
                    size="sm"
                    quiet
                    onClick={() => {
                      unsettleThreads(pickedSessions.map((s) => s.id));
                      clearSelection();
                    }}
                  >
                    Unsettle
                  </Pill>
                )}
                <Pill size="sm" quiet onClick={clearSelection}>
                  Clear
                </Pill>
              </div>
            )}
          </div>
        </div>
        <SidebarFooter />
      </div>
      <CustomSnooze />
      {!hidden && (
        <Tooltip label="Drag to resize · Double-click to reset" side="right">
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            onPointerDown={onResize}
            // Back to the width a fresh window has, kept like any other width.
            onDoubleClick={() => setWidth(DEFAULT_WIDTH)}
            className="group absolute top-0 right-[-3px] bottom-0 z-10 w-[7px] cursor-col-resize"
          >
            <div className="mx-auto h-full w-px bg-transparent group-hover:bg-fill" />
          </div>
        </Tooltip>
      )}
    </aside>
  );
}
