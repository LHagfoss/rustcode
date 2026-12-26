/**
 * Cached pure derivations over a thread's immutable `items` array so switching
 * back to an already-loaded long thread does not recompute turn folding, tool
 * grouping, completions, replies or timeline titles on every mount.
 */

import type { ActivityDetail } from "../lib/activityDetail";
import {
  collapseNotices,
  collapseRepeats,
  type FoldRow,
  foldTurns,
  groupStatuses,
  groupTools,
  turnItemsByEnd,
} from "./fold";
import {
  newDayMessages,
  retriedStarts,
  splitSubagentSteps,
  type TranscriptItem,
  type TurnCompletion,
  turnCompletion,
} from "./thread";
import { foldUpdateRuns } from "./updateRuns";

/** Per-`items` derivations that depend only on the immutable transcript array. */
export interface TranscriptBaseModel {
  visible: TranscriptItem[];
  subagentSteps: ReadonlyMap<string, Extract<TranscriptItem, { kind: "tool" }>[]>;
  newDays: Set<string>;
  turnReply: { byEnd: Record<string, { id: string; text: string; userTurnIndex: number }> };
  completions: Record<string, TurnCompletion | null>;
  latestEndId: string | undefined;
}

/** A turn marker for the timeline rail, cached with its folded rows. */
export interface CachedTurn {
  row: number;
  id: string;
  title: string;
}

/** Folded base rows before per-mount overlays (agents, branches, approvals, queue). */
export interface FoldedBaseModel<TRow> {
  grouped: TRow[];
}

const baseCache = new WeakMap<readonly TranscriptItem[], TranscriptBaseModel>();
const idleTurnItemsCache = new WeakMap<readonly TranscriptItem[], Record<string, TranscriptItem[]>>();
const foldedCache = new WeakMap<readonly TranscriptItem[], Map<string, unknown[]>>();
const turnTitleCache = new WeakMap<TranscriptItem | TranscriptItem[], string>();
const completionCache = new WeakMap<TranscriptItem, TurnCompletion | null>();

const MAX_FOLDED_VARIANTS = 4;

/** Computes or returns the cached base derivations for an immutable `items` array. */
export function transcriptBaseModel(items: TranscriptItem[]): TranscriptBaseModel {
  const hit = baseCache.get(items);
  if (hit) return hit;

  const split = splitSubagentSteps(items);
  const retried = retriedStarts(split.items);
  const visible = retried.size ? split.items.filter((item) => !retried.has(item.id)) : split.items;
  const subagentSteps = split.steps;
  const newDays = newDayMessages(visible);

  const byEnd: Record<string, { id: string; text: string; userTurnIndex: number }> = {};
  const completions: Record<string, TurnCompletion | null> = {};
  let last: { id: string; text: string } | undefined;
  let userTurns = 0;
  let latestEndId: string | undefined;

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind === "assistant") {
      last = { id: item.id, text: item.text };
    } else if (item.kind === "user") {
      userTurns += 1;
      last = undefined;
    } else if (item.kind === "turnEnd") {
      latestEndId = item.id;
      if (last && userTurns > 0) {
        byEnd[item.id] = { ...last, userTurnIndex: userTurns - 1 };
      }
      let done = completionCache.get(item);
      if (done === undefined) {
        done = turnCompletion(items, i);
        completionCache.set(item, done);
      }
      completions[item.id] = done;
    }
  }

  const model: TranscriptBaseModel = {
    visible,
    subagentSteps,
    newDays,
    turnReply: { byEnd },
    completions,
    latestEndId,
  };
  baseCache.set(items, model);
  return model;
}

/** Cached `turnItemsByEnd` for an idle thread whose items array has not changed. */
export function cachedIdleTurnItems(items: readonly TranscriptItem[]): Record<string, TranscriptItem[]> {
  const hit = idleTurnItemsCache.get(items);
  if (hit) return hit;
  const computed = turnItemsByEnd(items, undefined, false);
  idleTurnItemsCache.set(items, computed);
  return computed;
}

/**
 * Settings › Chat › Activity detail › Detailed: every finished turn starts open, and the reader's
 * set holds the turns they closed. Groups and steps keep the set's own meaning.
 */
export function turnsOpenByDefault(closed: ReadonlySet<string>): ReadonlySet<string> {
  return {
    has: (key: string) => (key.startsWith("fold-") ? !closed.has(key) : closed.has(key)),
  } as ReadonlySet<string>;
}

/** Stable cache key for the open-fold set. */
export function foldStateKey(
  running: boolean,
  detail: ActivityDetail,
  searching: boolean,
  open: ReadonlySet<string>,
): string {
  const flags = `${running ? 1 : 0}${detail[0]}${searching ? 1 : 0}`;
  if (searching || open.size === 0) return flags;
  if (open.size === 1) {
    const only = open.values().next().value as string;
    return `${flags}:${only}`;
  }
  return `${flags}:${Array.from(open).sort().join("\0")}`;
}

/** Detailed keeps every call on its own row; the others group runs of calls (`Read 5 files`). */
function groupRuns(
  rows: FoldRow[],
  shown: ReadonlySet<string>,
  live: boolean,
  detail: ActivityDetail,
): FoldRow[] {
  return detail === "detailed" ? rows : groupTools(rows, shown, live);
}

/** Computes or returns cached folded/grouped rows for `(items, running, detail, shown)`. */
export function cachedFoldedRows<TRow extends { key: string; item?: TranscriptItem }>(
  items: readonly TranscriptItem[],
  visible: TranscriptItem[],
  running: boolean,
  shown: ReadonlySet<string>,
  detail: ActivityDetail,
  searching: boolean,
  open: ReadonlySet<string>,
  resumeText: string,
): TRow[] {
  const key = foldStateKey(running, detail, searching, open);
  let variants = foldedCache.get(items);
  const hit = variants?.get(key);
  if (hit) return hit as TRow[];

  const grouped = collapseRepeats(
    groupStatuses(
      collapseNotices(
        foldUpdateRuns(
          groupRuns(
            foldTurns(visible, running, shown, { showTools: detail !== "hidden" }),
            shown,
            running && !searching,
            detail,
          ),
          shown,
        ) as TRow[],
      ),
      shown,
      !searching,
    ) as TRow[],
    (item) => item.kind === "user" && item.text === resumeText,
  );

  if (!variants) {
    variants = new Map();
    foldedCache.set(items, variants);
  } else if (variants.size >= MAX_FOLDED_VARIANTS) {
    const oldest = variants.keys().next().value;
    if (oldest !== undefined) variants.delete(oldest);
  }
  variants.set(key, grouped);
  return grouped;
}

/** Caches a title per immutable user item or status group. */
export function cachedTurnTitle(
  item: Extract<TranscriptItem, { kind: "user" }>,
  format: (text: string) => string,
  key: TranscriptItem | TranscriptItem[] = item,
): string {
  const hit = turnTitleCache.get(key);
  if (hit !== undefined) return hit;
  const title = format(item.text);
  turnTitleCache.set(key, title);
  return title;
}
