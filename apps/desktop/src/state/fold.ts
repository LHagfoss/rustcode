// Turn folding (docs/design.md, Turn fold):
// while a turn runs, the timer shows its activity and the latest reply streams
// below it;
// once it ends, its work (thoughts, tool calls, subagents, the replies written
// between steps) folds under one "Worked for 1m 3s" divider above the final
// answer. What stays visible: the message you sent, the final answer,
// subagents and threads it started, notices, and the turn's footer (time,
// Changes). Pure, so the
// transcript and the tests share it; one pass over the items.

import type { Checkpoint } from "../acp/v2";
import { htmlRenderOf } from "../smartui/htmlRender";
import { CONTINUE_AFTER_COMPACTION_LINE } from "./autoCompact";
import { noticeLine, subagentOf, type TranscriptItem, type TurnCompletion } from "./thread";
import { orchestrationTool, runToolIdent, splitToolName } from "./toolNames";
import { failedPull } from "./updateRuns";
import { recordedWake } from "./wakeNotice";

export interface TurnFold {
  /** Stable per turn: its footer's id, else its first step's. */
  key: string;
  open: boolean;
  elapsedMs?: number;
  /** Thoughts, tool calls and in-between replies folded away. */
  steps: number;
  tools: number;
  /** Steps that failed. They keep the mark inside; the header says nothing about them. */
  failed: number;
  /** Distinct files the turn's tool calls changed. */
  files: number;
  /** You stopped the turn. */
  stopped?: boolean;
  /** The turn itself failed: the one case a red mark belongs on its header. */
  failedTurn?: boolean;
  /** When the turn ended, for a turn that wrote no answer: its header carries the time. */
  time?: number;
  /** The turn wrote an answer, so the footer under it has something to copy and keeps the time. */
  answered: boolean;
  /** What a turn that wrote no answer did, `Read 1 file and edited 1 file`: its header is all the reader sees of it. */
  summary?: string;
}

/** A run of finished steps shown as one row: `Read 4 files and ran 2 commands`. */
export interface ToolGroup {
  key: string;
  open: boolean;
  count: number;
  failed: number;
  label: string;
  /** The kind most of its calls are, for the row's icon. */
  kind?: string;
}

/**
 * The one change line a finished turn draws: the harness's own report of what
 * it changed and which checks it ran, else the engine's checkpoint. Never both,
 * so a turn states its numbers from one source and cannot contradict itself.
 */
export type TurnChangeLine =
  | { kind: "completion"; completion: TurnCompletion }
  | { kind: "checkpoint"; checkpoint: Checkpoint };

/**
 * The change line a finished turn draws, if any. A completion card wins where
 * the harness reported one, since it carries the checks too, and the checkpoint
 * chip draws only where it did not; a turn therefore shows one set of numbers.
 * Where it draws is the transcript's to decide: the newest finished turn keeps
 * it in view under its footer, an older one folds it with its steps.
 */
export function turnChangeLine({
  completion,
  checkpoint,
}: {
  completion?: TurnCompletion | null;
  checkpoint?: Checkpoint | null;
}): TurnChangeLine | undefined {
  if (completion) return { kind: "completion", completion };
  if (checkpoint?.filesChanged) return { kind: "checkpoint", checkpoint };
  return undefined;
}

/** The newest finished turn: the one that keeps its change line in view. */
export function newestTurnEnd(rows: readonly (FoldRow | { item?: TranscriptItem })[]): string | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const item = "item" in row ? row.item : undefined;
    if (item?.kind === "turnEnd") return item.id;
  }
  return undefined;
}

export type FoldRow =
  | { key: string; item: TranscriptItem; inFold?: string }
  | { key: string; fold: TurnFold; inFold?: string }
  | { key: string; group: ToolGroup; inFold?: string };

/** The fold a finished turn draws under, from its footer's id. */
export function turnFoldKey(endId: string): string {
  return `fold-${endId}`;
}

/** A row as the fold's shape sees it: the transcript's rows, and the fold's own. */
export type FoldBlockRow = { key: string; inFold?: string; fold?: TurnFold; group?: ToolGroup };

/**
 * The finished turns that draw their change line in their own footer: the newest one, which keeps
 * it in view, and any turn with nothing folded. A turn whose work was only a reply has no
 * `Worked for …` row to hold the line, so folding it away would hide the turn's changes for good.
 * An older turn with steps keeps its line inside its fold, so it is there when the turn is opened.
 */
export function footerChangeTurns(
  ends: readonly string[],
  { last, folded }: { last?: string; folded: ReadonlySet<string> },
): string[] {
  return ends.filter((id) => id === last || !folded.has(id));
}

/**
 * Where each open fold's steps end, by fold key: the row index of its last step.
 * An older turn's change line draws there, as the last row inside its fold, so
 * it appears only when the reader has opened that turn's `Worked for …`. A fold
 * that is closed is not in `rows` at all, and so has no end.
 */
export function foldEnds(rows: readonly FoldBlockRow[]): Record<string, number> {
  const ends: Record<string, number> = {};
  // A group row's children name the group, not the fold: the group row itself names its fold.
  const foldOfGroup: Record<string, string> = {};
  let open: string | undefined;
  rows.forEach((row, i) => {
    if (row.fold) {
      open = row.fold.open ? row.fold.key : undefined;
      return;
    }
    if (!row.inFold) {
      open = undefined;
      return;
    }
    if (!open) return;
    if (row.inFold !== open && foldOfGroup[row.inFold] !== open) return;
    if (row.group) foldOfGroup[row.key] = open;
    ends[open] = i;
  });
  return ends;
}

/**
 * Which row the harness is writing into, or -1: the row of the last item the turn appended, while
 * it runs. Taken from the items, not from the last row that holds one, because the rows after a
 * reply disappear into a fold as the turn works (the timer gathers its activity), and a
 * row index then named that old reply the live row again after every call, fading its words in
 * afresh (ui/Transcript.tsx, lib/reveal.ts).
 */
export function writingRow(
  rows: readonly (FoldBlockRow & { item?: TranscriptItem })[],
  items: readonly TranscriptItem[],
  running: boolean,
): number {
  if (!running) return -1;
  const id = items.at(-1)?.id;
  return id === undefined ? -1 : rows.findIndex((row) => row.item?.id === id);
}

const CARD_CALLS = new Set(["start_session", "fan_out", "message_session", "run_workflow"]);

/** Whether an item stays in view when its turn folds. */
function staysVisible(item: TranscriptItem): boolean {
  return (
    item.kind === "user" ||
    item.kind === "turnEnd" ||
    item.kind === "handoff" ||
    item.kind === "status" ||
    item.kind === "switch" ||
    item.kind === "notice" ||
    // What was asked and answered is part of the record, folded turns or not.
    item.kind === "question" ||
    // Who was sent off, and how it went: the row keeps saying after the turn ends.
    (item.kind === "tool" &&
      (!!subagentOf(item) ||
        CARD_CALLS.has(orchestrationTool(item.title) ?? "") ||
        htmlRenderOf(item) !== undefined))
  );
}

/** How a transcript folds beyond the turns the reader opened. */
export interface FoldOptions {
  /**
   * False for Settings › Chat › Activity detail › Hidden: a finished turn's `Worked for …` line
   * has nothing to open, and a running turn draws none of its calls; what stays visible
   * (subagents, threads it started, notices, questions) still does.
   */
  showTools?: boolean;
}

/**
 * The transcript's rows with finished turns folded. `open` holds the keys of
 * the turns the reader opened. The last turn while `running` never folds.
 */
export function foldTurns(
  all: TranscriptItem[],
  running: boolean,
  open: ReadonlySet<string>,
  { showTools = true }: FoldOptions = {},
): FoldRow[] {
  const rows: FoldRow[] = [];
  const items = all.filter((item) => !isPlumbing(item));
  let start = 0;
  for (let i = 0; i <= items.length; i++) {
    // A turn runs from a message you sent (or the end of the previous turn, for
    // a woken continuation with no user message) up to the next boundary.
    const item = items[i];
    const boundary =
      i === items.length ||
      (i > start && ((item?.kind === "user" && !item.steered) || items[i - 1]!.kind === "turnEnd"));
    if (!boundary) continue;
    const last = items[i - 1]?.kind === "turnEnd" ? i - 2 : i - 1;
    let first = last;
    while (first >= start && items[first]?.kind === "assistant") first--;
    if (first >= start && first < last && htmlRenderOf(items[first]!) !== undefined) {
      const visual = items[first]!;
      items.copyWithin(first, first + 1, last + 1);
      items[last] = visual;
    }
    pushTurn(items, start, i, running && i === items.length, open, rows, showTools);
    start = i;
  }
  return rows;
}

export const QUICK_REPLY_MS = 5_000;

const PLUMBING = new Set(["ToolSearch"]);

export function isPlumbing(item: TranscriptItem): boolean {
  return item.kind === "tool" && item.status === "completed" && PLUMBING.has(item.title.trim());
}

function pushTurn(
  items: TranscriptItem[],
  from: number,
  to: number,
  live: boolean,
  open: ReadonlySet<string>,
  rows: FoldRow[],
  showTools: boolean,
) {
  // The final answer: the replies at the end of the turn, after its last step.
  let answerFrom = to;
  for (let i = to - 1; i >= from; i--) {
    const item = items[i]!;
    if (item.kind === "assistant") answerFrom = i;
    else if (staysVisible(item) && item.kind !== "user") continue;
    else break;
  }
  const end = items[to - 1]?.kind === "turnEnd" ? items[to - 1] : undefined;
  const folds = (item: TranscriptItem) =>
    !staysVisible(item) || (showTools && !!end && item.kind === "notice" && accessNotice(item));
  const work: number[] = [];
  for (let i = from; i < to; i++) {
    const item = items[i]!;
    if (folds(item) && i < answerFrom) work.push(i);
  }
  if (live) {
    pushLiveTurn(items, from, to, rows, showTools);
    return;
  }
  if (!work.length) {
    // A plain reply keeps its duration in the footer. An empty or unsuccessful turn
    // still has a divider, even without steps to open.
    const timed =
      end?.kind === "turnEnd" && end.elapsedMs !== undefined && end.elapsedMs >= QUICK_REPLY_MS
        ? end
        : undefined;
    const at = answerFrom < to ? answerFrom : items.indexOf(end as TranscriptItem, from);
    for (let i = from; i < to; i++) {
      if (timed && i === at) {
        const fold = replyFold(timed, items, answerFrom, to);
        if (!fold.answered || fold.stopped || fold.failedTurn) rows.push({ key: fold.key, fold });
      }
      rows.push({ key: items[i]!.id, item: items[i]! });
    }
    return;
  }
  const key = turnFoldKey(end?.id ?? items[work[0]!]!.id);
  const files = new Set<string>();
  let tools = 0;
  let failed = 0;
  for (const i of work) {
    const item = items[i]!;
    if (item.kind !== "tool") continue;
    tools++;
    if (item.status === "failed") failed++;
    for (const diff of item.diffs) files.add(diff.path);
  }
  const fold: TurnFold = {
    key,
    // With tool calls hidden the divider is the whole record of the work: it has nothing to open.
    open: showTools && open.has(key),
    elapsedMs: end?.kind === "turnEnd" ? end.elapsedMs : undefined,
    stopped: end?.kind === "turnEnd" && end.outcome === "cancelled",
    failedTurn: end?.kind === "turnEnd" && end.outcome === "failed",
    time: end?.kind === "turnEnd" ? end.at : undefined,
    answered: items.slice(answerFrom, to).some((item) => item.kind === "assistant" && !!item.text.trim()),
    steps: showTools ? work.length : 0,
    tools,
    failed,
    files: files.size,
  };
  if (!fold.answered) fold.summary = workSummary(work.map((i) => items[i]!));
  const firstWork = work[0]!;
  for (let i = from; i < to; i++) {
    const item = items[i]!;
    if (i === firstWork) rows.push({ key, fold });
    const folded = i < answerFrom && folds(item);
    if (!folded) rows.push({ key: item.id, item });
    else if (fold.open) rows.push({ key: item.id, item, inFold: key });
  }
}

/** The divider over a turn that did nothing but reply: its time, and no steps to open. */
function replyFold(
  end: Extract<TranscriptItem, { kind: "turnEnd" }>,
  items: TranscriptItem[],
  answerFrom: number,
  to: number,
): TurnFold {
  return {
    key: turnFoldKey(end.id),
    open: false,
    elapsedMs: end.elapsedMs,
    stopped: end.outcome === "cancelled",
    failedTurn: end.outcome === "failed",
    time: end.at,
    answered: items.slice(answerFrom, to).some((item) => item.kind === "assistant" && !!item.text.trim()),
    steps: 0,
    tools: 0,
    failed: 0,
    files: 0,
  };
}

/**
 * The running turn keeps individual calls for the activity list.
 */
function pushLiveTurn(
  items: TranscriptItem[],
  from: number,
  to: number,
  rows: FoldRow[],
  showTools: boolean,
) {
  for (let i = from; i < to; i++) {
    const item = items[i]!;
    // Hidden calls leave the working line to say what the turn does; an approval a hidden call
    // waits on goes to the transcript's foot, where it is still answered.
    if (!showTools && item.kind === "tool" && !staysVisible(item)) continue;
    rows.push({ key: item.id, item });
  }
}

/** What the folded work did, by its tool calls; thoughts alone say nothing. */
function workSummary(work: TranscriptItem[]): string | undefined {
  const kinds = work.flatMap((item) => (item.kind === "tool" ? kindsOf(item) : []));
  return kinds.length ? toolGroupLabel(kinds) : undefined;
}

/** The divider's words: `Worked for 1m 3s`, or `You stopped after 12s`. */
export function foldLabel(fold: TurnFold, formatDuration: (ms: number) => string): string {
  // Under a second still reads as `1s`, never `0s`.
  const time = fold.elapsedMs !== undefined ? formatDuration(Math.max(fold.elapsedMs, 1000)) : undefined;
  if (fold.stopped) return time ? `You stopped after ${time}` : "You stopped this response";
  return time ? `Worked for ${time}` : "Worked";
}

/** Fewer finished calls in a row than this stay as they are. */
export const GROUP_MIN = 2;

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

/** The calls that reach other threads, by what they do to them. */
const ORCHESTRATION_KIND: Record<string, string> = {
  start_session: "start",
  fan_out: "start",
  message_session: "message",
  wait_session: "wait",
  read_session: "read_thread",
  list_sessions: "list_thread",
  search_sessions: "find_thread",
  update_session: "manage_thread",
  organize_threads: "manage_thread",
  configure_session: "manage_thread",
  compact_session: "manage_thread",
  interrupt_session: "manage_thread",
  transfer_session: "manage_thread",
  list_harnesses: "lookup",
  list_worktrees: "lookup",
  list_projects: "lookup",
  list_machines: "lookup",
  list_pull_requests: "lookup",
  list_pending_requests: "lookup",
  list_scheduled_tasks: "lookup",
  thread_status: "lookup",
  worktree_status: "lookup",
  workflow_status: "lookup",
  read_project: "lookup",
};

/** What a call does, from its ACP kind, else its title. */
export function inferToolKind(item: { toolKind?: string; title: string }): string {
  if (item.toolKind && item.toolKind !== "other") return item.toolKind;
  const t = item.title.toLowerCase();
  // Orchestration calls before the verbs: `read_session` is not a file read, and
  // `start_session` is not a shell. Another server's `start_session` is its own
  // tool, and reads as it always did.
  const called = orchestrationTool(item.title);
  if (called) return ORCHESTRATION_KIND[called] ?? "other";
  const split = splitToolName(item.title);
  const wrapped = runToolIdent(item.title);
  if (split.server || wrapped) {
    const name = split.tool.toLowerCase();
    if (/(search|find|grep|glob)/.test(name)) return "search";
    if (/(subagent|agent|delegate)/.test(name)) return "agent";
    return "other";
  }
  if (/^(glob|grep|rg|search|find|list|ls)/.test(t)) return "search";
  if (/^(read|cat|view|open)/.test(t)) return "read";
  if (/^(edit|write|apply|patch|create|replace)/.test(t)) return "edit";
  if (/^(bash|shell|exec|run|command)/.test(t)) return "execute";
  if (/^(web|fetch|http|read url|browse)/.test(t)) return "fetch";
  if (/(agent|task|delegate)/.test(t)) return "agent";
  if (/skill/.test(t)) return "skill";
  return "other";
}

type GroupRow = {
  key: string;
  item: ToolItem | NoticeItem;
  inFold?: string;
};

function accessNotice(item: NoticeItem): boolean {
  return item.tone === "info" && !item.progress && / · allowed by (Full access|Auto-edit)$/.test(item.text);
}

/** A finished tool call that can fold into its neighbours; a subagent keeps its own row. */
function groupable(row: FoldRow, live = false): row is GroupRow {
  if (!("item" in row)) return false;
  const item = row.item;
  if (item.kind === "notice") return accessNotice(item);
  return (
    item.kind === "tool" &&
    item.title !== "spawn_agent" &&
    !subagentOf(item) &&
    htmlRenderOf(item) === undefined &&
    !CARD_CALLS.has(orchestrationTool(item.title) ?? "") &&
    (live || item.status === "completed" || item.status === "failed")
  );
}

export type LiveActivity = Extract<TranscriptItem, { kind: "thought" | "tool" | "assistant" | "notice" }>;

export function isActivity(
  item: TranscriptItem,
  beforeAction: boolean,
  approval: boolean,
): item is LiveActivity {
  if (item.kind === "assistant") return beforeAction;
  if (item.kind === "thought") return true;
  return (
    (item.kind === "tool" || item.kind === "notice") && !approval && groupable({ key: item.id, item }, true)
  );
}

export function liveHeaderIndex(rows: readonly { item?: TranscriptItem }[], start: number): number {
  for (let i = rows.length - 1; i >= start; i--) {
    const item = rows[i]!.item;
    if (item?.kind !== "user" || !item.steered) continue;
    let at = i + 1;
    while (isCompactionNotice(rows[at]?.item)) at++;
    return at;
  }
  return start;
}

export function liveActivityStart(
  rows: readonly (FoldBlockRow & {
    item?: TranscriptItem;
    threads?: unknown;
    agents?: unknown;
    approval?: { asyncFollowUp?: boolean };
    statusGroup?: unknown;
  })[],
  start: number,
): number {
  let afterReply: number | undefined;
  let hasWork = false;
  for (let i = rows.length - 1; i >= start; i--) {
    const row = rows[i]!;
    if (row.threads || row.agents || row.statusGroup || row.approval?.asyncFollowUp)
      return afterReply ?? i + 1;
    const item = row.item;
    if (!item) continue;
    if (
      item.kind === "turnEnd" ||
      (item.kind === "user" && !item.steered) ||
      (item.kind === "notice" && item.turnStart === "woken")
    )
      break;
    if (staysVisible(item) && !groupable({ key: row.key, item })) return afterReply ?? i + 1;
    if (item.kind === "assistant") {
      if (hasWork) afterReply ??= i + 1;
    } else if (!staysVisible(item)) hasWork = true;
  }
  return start;
}

export function compactLiveSteps<
  T extends { key: string; item?: TranscriptItem; inFold?: string; approval?: unknown },
>(rows: T[], start: number): LiveActivity[] {
  const steps: LiveActivity[] = [];
  const lastAction = rows.findLastIndex(
    ({ item }) => item && item.kind !== "assistant" && !staysVisible(item),
  );
  let write = start;
  for (let i = start; i < rows.length; i++) {
    const row = rows[i]!;
    const item = row.item;
    if (!row.inFold && item && isActivity(item, i < lastAction, !!row.approval)) {
      steps.push(item);
      continue;
    }
    rows[write++] = row;
  }
  rows.length = write;
  return steps;
}

/** The tool kinds a row stands for. */
function kindsOf(item: GroupRow["item"]): string[] {
  if (item.kind === "notice") return [];
  return [inferToolKind(item)];
}

const VERBS: [kinds: string[], one: string, many: (n: number) => string][] = [
  [["start"], "started 1 thread", (n) => `started ${n} threads`],
  [["message"], "messaged 1 thread", (n) => `messaged ${n} threads`],
  [["wait"], "waited for threads", () => "waited for threads"],
  [["read_thread"], "read 1 thread", (n) => `read ${n} threads`],
  [["list_thread"], "listed threads", () => "listed threads"],
  [["find_thread"], "searched threads", (n) => `searched threads ${n} times`],
  [["manage_thread"], "updated 1 thread", (n) => `made ${n} thread changes`],
  [["lookup"], "checked RustCode", (n) => `checked RustCode ${n} times`],
  [["read"], "read 1 file", (n) => `read ${n} files`],
  [["edit", "delete", "move"], "edited 1 file", (n) => `edited ${n} files`],
  [["execute"], "ran 1 command", (n) => `ran ${n} commands`],
  [["search"], "searched once", (n) => `searched ${n} times`],
  [["fetch"], "fetched 1 page", (n) => `fetched ${n} pages`],
  [["think"], "thought", (n) => `thought ${n} times`],
];

/** The kind most of a run's calls are (the first on a tie), for its icon. */
export function dominantKind(kinds: (string | undefined)[]): string | undefined {
  const counts = new Map<string, number>();
  for (const k of kinds) if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  let best: string | undefined;
  for (const [k, n] of counts) if (!best || n > counts.get(best)!) best = k;
  return best;
}

/**
 * What a run of calls did: the two most frequent actions
 * in a sentence, then the rest as other actions. `Read 4 files and ran 2
 * commands`, `Ran 2 commands, read 1 file and performed 2 other actions`.
 */
export function toolGroupLabel(kinds: (string | undefined)[]): string {
  const counts = VERBS.map(([names, one, many]) => {
    const n = kinds.filter((k) => !!k && names.includes(k)).length;
    return { n, text: n === 1 ? one : many(n) };
  });
  const parts = counts.filter((c) => c.n > 0).sort((a, b) => b.n - a.n);
  const shown = parts.slice(0, 2).map((p) => p.text);
  const rest = kinds.length - parts.slice(0, 2).reduce((sum, p) => sum + p.n, 0);
  if (rest) shown.push(`performed ${rest} other ${rest === 1 ? "action" : "actions"}`);
  const sentence = shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0]!;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

function activityLabel(kinds: string[], notices: NoticeItem[]): string {
  if (!notices.length) return toolGroupLabel(kinds);
  const count = notices.reduce((n, item) => n + (item.count ?? 1), 0);
  const modes = new Set(notices.map((item) => item.text.split(" · allowed by ").at(-1)));
  const reason = modes.size === 1 ? ` by ${[...modes][0]}` : "";
  const access = `${count} ${count === 1 ? "action" : "actions"} allowed${reason}`;
  if (!kinds.length) return access;
  const summary = kinds.every((kind) => kind === "other")
    ? `${kinds.length} tool ${kinds.length === 1 ? "call" : "calls"}`
    : toolGroupLabel(kinds);
  return `${access} · ${summary}`;
}

/**
 * Folds runs of `GROUP_MIN` or more finished tool calls (and the thoughts
 * between them) into one group row each, so
 * a turn of fifty calls reads as a handful of lines. A call still running
 * stays in view. `open` holds the groups the reader opened; an open group
 * keeps its header above the calls.
 */
export function groupTools(rows: FoldRow[], open: ReadonlySet<string>, live = false): FoldRow[] {
  const out: FoldRow[] = [];
  const liveFrom = live ? liveActivityStart(rows, 0) : rows.length;
  let i = 0;
  while (i < rows.length) {
    const row = rows[i]!;
    if ((i >= liveFrom && !row.inFold) || !groupable(row)) {
      out.push(row);
      i++;
      continue;
    }
    let j = i;
    while (j < rows.length) {
      const next = rows[j]!;
      if (!groupable(next) || next.inFold !== row.inFold) break;
      j++;
    }
    const run = rows.slice(i, j) as GroupRow[];
    const calls = run.filter((r) => r.item.kind === "tool").length;
    const notices = run.flatMap(({ item }) => (item.kind === "notice" ? [item] : []));
    const mixed = notices.some((item) => item.text !== notices[0]?.text);
    const singlePermission =
      row.inFold &&
      calls === 1 &&
      notices.length === 1 &&
      (notices[0]!.count ?? 1) === 1 &&
      run.some(({ item }) => item.kind === "tool" && item.status === "completed");
    const accessRun = mixed || (notices.length > 0 && calls > 0);
    if (singlePermission || (!accessRun && (run.length < GROUP_MIN || calls === 0))) {
      out.push(...run);
    } else {
      const key = `tools-${run[0]!.key}`;
      const toolKinds = run.flatMap((r) => kindsOf(r.item));
      const group: ToolGroup = {
        key,
        open: open.has(key),
        count: run.length,
        failed: run.filter((r) => r.item.kind === "tool" && r.item.status === "failed").length,
        label: activityLabel(toolKinds, notices),
        kind: dominantKind(toolKinds),
      };
      out.push({ key, group, inFold: row.inFold });
      if (group.open) for (const r of run) out.push({ ...r, inFold: key });
    }
    i = j;
  }
  return out;
}

// ---------------------------------------------------------------- notices

type NoticeItem = Extract<TranscriptItem, { kind: "notice" }>;

function isCompactionNotice(item?: TranscriptItem): item is NoticeItem {
  return (
    item?.kind === "notice" &&
    item.tone === "info" &&
    !item.progress &&
    /^(?:(?:context|history) compacted|compacted automatically)\.?$/i.test(item.text.trim())
  );
}

/** The quiet notice a row draws, when it draws one that has finished (a running compaction is not). */
function settledNotice(row: { item?: TranscriptItem }): NoticeItem | undefined {
  const item = row.item;
  return item?.kind === "notice" && !item.progress ? item : undefined;
}

/**
 * A row per notice, except that copies of the same one back to back become one row that says how
 * many (`×6`): an access mode that lets calls through without asking appends a notice per call
 * (`state/host.ts` `permitted`), and six identical lines say what one does. Only the same text in
 * the same tone, with nothing else between them, collapses; every other notice keeps its row and
 * the order it came in.
 */
export function collapseNotices<T extends { key: string; item?: TranscriptItem; inFold?: string }>(
  rows: readonly T[],
): T[] {
  const out: T[] = [];
  for (const row of rows) {
    const notice = settledNotice(row);
    const prev = out.at(-1);
    const before = prev ? settledNotice(prev) : undefined;
    if (
      row.item?.kind === "user" &&
      row.item.continued &&
      isCompactionNotice(before) &&
      !prev?.inFold &&
      !row.inFold &&
      noticeLine(row.item.text) === CONTINUE_AFTER_COMPACTION_LINE
    ) {
      out[out.length - 1] = { ...row, compaction: before };
      continue;
    }
    if (
      prev &&
      notice &&
      before &&
      before.text === notice.text &&
      before.tone === notice.tone &&
      prev.inFold === row.inFold
    ) {
      // The first notice keeps the row, and so its key: the row stays where it was and holds still
      // while the count climbs. A count the item already carries adds to it.
      out[out.length - 1] = {
        ...prev,
        item: { ...before, count: (before.count ?? 1) + (notice.count ?? 1) },
      } as T;
      continue;
    }
    out.push(row);
  }
  return out;
}

/** A run of adjacent status dividers, folded into one bar that opens to show each line. */
export interface StatusGroup {
  count: number;
  open: boolean;
  items: TranscriptItem[];
}

export interface StatusGroupRowShape {
  key: string;
  statusGroup: StatusGroup;
}

/** Whether a row is one of the quiet status dividers a reader can skip over. */
function statusDivider(row: { item?: TranscriptItem; inFold?: string }, groupWakes: boolean) {
  if (row.inFold || !row.item) return false;
  const item = row.item;
  if (groupWakes && item.kind === "user" && item.wake) {
    const notice = recordedWake(item);
    return notice &&
      !notice.stalled &&
      !notice.needsUser &&
      notice.finished.length &&
      notice.finished.every((d) => d.state === "done" || d.state === "failed")
      ? "delegate"
      : false;
  }
  if (item.kind === "switch" || item.kind === "handoff") return "status";
  return item.kind === "notice" && item.tone === "info" && !item.progress && !failedPull(item.text)
    ? "status"
    : false;
}

/**
 * Adjacent status dividers (a model or effort switch, a handoff, an info notice) read as one
 * expandable "N status updates" bar. `open` holds the group keys the reader opened; an open
 * group keeps its header above the lines it holds. Any other row between them breaks the run.
 */
export function groupStatuses<T extends { key: string; item?: TranscriptItem; inFold?: string }>(
  rows: readonly T[],
  open: ReadonlySet<string>,
  groupWakes = true,
): (T | StatusGroupRowShape)[] {
  const out: (T | StatusGroupRowShape)[] = [];
  for (let i = 0; i < rows.length; ) {
    const first = rows[i]!;
    const kind = statusDivider(first, groupWakes);
    if (!kind) {
      out.push(first);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < rows.length && statusDivider(rows[j]!, groupWakes) === kind) j++;
    const run = rows.slice(i, j);
    if (run.length < 2) {
      out.push(first);
      i = j;
      continue;
    }
    const failed =
      kind === "delegate" && run.some(({ item }) => item?.kind === "user" && recordedWake(item)?.failed);
    const key = `${failed ? "failed-" : ""}statuses-${first.key}`;
    const expanded = failed ? !open.has(key) : open.has(key);
    out.push({
      key,
      ...(kind === "delegate" && { item: run.at(-1)!.item }),
      statusGroup: {
        count: run.length,
        open: expanded,
        items: run.map((r) => r.item!),
      },
    });
    i = j;
  }
  return out;
}

// ---------------------------------------------------------------- stable rows

/**
 * Whether two values are the same down to `depth` levels of plain objects and
 * arrays, comparing what lies below that by identity. Bounded, so a long
 * reply's text or a tool's output is never walked: it is a leaf, compared
 * with `===`.
 */
export function sameShallow(a: unknown, b: unknown, depth: number): boolean {
  if (a === b) return true;
  if (depth <= 0 || typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameShallow(a[i], b[i], depth - 1)) return false;
    return true;
  }
  if (Array.isArray(b) || Object.getPrototypeOf(a) !== Object.prototype) return false;
  if (Object.getPrototypeOf(b) !== Object.prototype) return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  let count = 0;
  for (const key in x) {
    count++;
    if (!(key in y) || !sameShallow(x[key], y[key], depth - 1)) return false;
  }
  for (const _ in y) count--;
  return count === 0;
}

/**
 * The transcript's rows, with each row that did not change since `previous`
 * kept as the object it was there. The fold and the grouping build every row
 * afresh, so a streamed chunk handed each memoised row (a turn's
 * `Worked for …`, a group of calls) a new object and redrew it; kept, only the
 * row whose item changed draws again. When nothing changed, `previous` itself
 * comes back, so what is derived from the rows holds too.
 */
export function keepUnchangedRows<T extends { key: string }>(previous: readonly T[], next: T[]): T[] {
  if (!previous.length) return next;
  const before = new Map<string, T>();
  for (const row of previous) before.set(row.key, row);
  let reused = 0;
  const out = next.map((row, i) => {
    const old = before.get(row.key);
    // A row, its parts (a fold, a group, a queued message) and their fields: three levels.
    if (!old || !sameShallow(old, row, 3)) return row;
    if (previous[i] === old) reused++;
    return old;
  });
  return reused === previous.length && out.length === previous.length ? (previous as T[]) : out;
}

/**
 * Each finished turn's own items, by its footer's id (or its opening row's id
 * for a replayed turn without a footer): everything since the turn before it,
 * so a wake turn (which has no message of its own) comes out whole. A turn
 * whose items are the ones `previous` held keeps that array, so its footer's
 * Trace is not handed a new one on every streamed chunk.
 */
export function turnItemsByEnd(
  items: readonly TranscriptItem[],
  previous: Readonly<Record<string, TranscriptItem[]>> = {},
  running = false,
): Record<string, TranscriptItem[]> {
  const map: Record<string, TranscriptItem[]> = {};
  let from = 0;
  let userId: string | undefined;
  let worked = false;
  const record = (id: string, to: number) => {
    const old = previous[id];
    const length = to - from;
    let kept = old?.length === length;
    for (let k = 0; kept && k < length; k++) kept = old![k] === items[from + k];
    map[id] = kept ? old! : items.slice(from, to);
    from = to;
    userId = undefined;
    worked = false;
  };
  for (let i = 0; i <= items.length; i++) {
    const item = items[i];
    const ended = i > from && items[i - 1]!.kind === "turnEnd";
    const nextTurn =
      i > from &&
      !ended &&
      worked &&
      ((item?.kind === "user" && !item.steered) || (i === items.length && !running));
    if (ended) {
      record(items[i - 1]!.id, i);
    } else if (nextTurn) {
      record(userId ?? items[from]!.id, i);
    }
    if (!item) break;
    if (item.kind === "user" && !item.steered) {
      userId ??= item.id;
    } else if (item.kind === "assistant" || item.kind === "tool" || item.kind === "thought") {
      worked = true;
    }
  }
  return map;
}

/**
 * The same automatic message sent back to back (two delegates resumed after one restart, say) as
 * one row that counts them: the first row stays, with `repeats` set to how many there were.
 */
export function collapseRepeats<
  T extends { key: string; item?: TranscriptItem; inFold?: string; repeats?: number },
>(rows: readonly T[], repeated: (item: TranscriptItem) => boolean): T[] {
  const out: T[] = [];
  for (const row of rows) {
    const prev = out.at(-1);
    if (
      prev?.item &&
      row.item &&
      repeated(row.item) &&
      repeated(prev.item) &&
      prev.item.kind === "user" &&
      row.item.kind === "user" &&
      prev.item.text === row.item.text &&
      prev.inFold === row.inFold
    ) {
      out[out.length - 1] = { ...prev, repeats: (prev.repeats ?? 1) + 1 };
      continue;
    }
    out.push(row);
  }
  return out;
}
