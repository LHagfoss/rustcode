// Initial row sizes for the virtualized transcript, before rendered rows are measured.

import { htmlRenderOf } from "../smartui/htmlRender";
import { COLLAPSED_MESSAGE_HEIGHT, messageCollapses, splitImageMarkers } from "../state/compose";
import { LIVE_LIST_CAP } from "./LiveStep";
import type { Row } from "./Transcript";

export const rowSizes = new Map<string, number>();
const ROW_SIZES_MAX = 20_000;

/** Remembers a measured row height in a bounded LRU map keyed by row id. */
export function rememberSize(key: string, size: number) {
  if (!rowSizes.has(key) && rowSizes.size >= ROW_SIZES_MAX)
    rowSizes.delete(rowSizes.keys().next().value as string);
  rowSizes.set(key, size);
}

/** Measures a virtualized transcript row and caches its height by key. */
export function measureTranscriptRow(
  rows: readonly Row[],
  element: Element,
  entry: ResizeObserverEntry | undefined,
  instance: {
    indexFromElement: (el: Element) => number;
    options: { estimateSize: (index: number) => number };
  },
): number {
  const index = instance.indexFromElement(element);
  const key = rows[index]?.key;
  if (!entry) return (key && rowSizes.get(key)) || instance.options.estimateSize(index);
  const size = measuredRowHeight(entry);
  if (key && key !== "working") rememberSize(key, size);
  return size;
}

export function measuredRowHeight(entry: Pick<ResizeObserverEntry, "borderBoxSize" | "contentRect">): number {
  return entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
}

/**
 * The pieces an estimate is made of, in the sizes the rows are drawn at: a sent bubble's padding and
 * the line it sits on, the time line under it, and the chips above it when it carries pictures or files.
 */
const BUBBLE_PADDING = 12;
const BODY_LINE = 24;
const META_LINE = 24;
const ATTACHMENT_CHIPS = 32;
/** A row of picture thumbnails (ui/Rows.tsx `THUMBNAIL`, 120px) and the 6px under it. */
const THUMBNAIL_ROW = 126;
/** A reply's picture while it loads (ui/MarkdownMedia.tsx, 240px) and the paragraph gap after it. */
const PICTURE_PLACEHOLDER = 256;
const MARKDOWN_PICTURE = /!\[[^\]\n]*\]\([^)\n]+\)/g;
/** The "Show full message" pill a folded bubble ends with, and its air above it. */
const SHOW_FULL_PILL = 30;

export function estimatedRowHeight(row: Row | undefined, hidden = false): number {
  if (hidden) return 0;
  if (!row) return 24;
  if (row.linked || row.settled) return 0;
  if (row.fold?.stopped || row.fold?.answered || row.fold?.failedTurn) return 28;
  if (row.fold || row.group) return 26;
  if (row.updates) return 24;
  if (row.queued) return 96;
  if (row.resume) return 30;
  if (row.branch) return 24;
  if (row.queueWake || row.queueNotice || isWakeRow(row) || (row.item?.kind === "user" && row.item.continued))
    return 28;
  if (row.statusGroup) return 28;
  if (row.working) return 28;
  if (row.activity) return Math.min(LIVE_LIST_CAP * 32, row.activity.length * 32);
  const item = row.item;
  if (!item) return 24;
  if (htmlRenderOf(item) !== undefined) return 320;
  if (item.kind === "tool") return 26 + (item.images?.length ? THUMBNAIL_ROW : 0);
  if (item.kind === "turnEnd") return 26;
  // The status card: a header line, then two lines a delegate.
  if (item.kind === "status") return 34 + item.rows.length * 44;
  // Thoughts start collapsed; the virtualizer measures the row when expanded.
  if (item.kind === "thought") return row.liveThought ? 28 : 24;
  // A sent bubble: its pictures and files above it, 12px of padding each way, its text, and the
  // 24px line under it that holds the time (shown on hover, laid out always). A long one folds at
  // `COLLAPSED_MESSAGE_HEIGHT` and keeps its "Show full message" pill, so its estimate never
  // reserves a screenful the row will not use.
  if (item.kind === "user") {
    const body = lines(item.text, 60) * BODY_LINE;
    const text = messageCollapses(body) ? COLLAPSED_MESSAGE_HEIGHT + SHOW_FULL_PILL : body;
    const sent = item.attachments ?? [];
    const markers = splitImageMarkers(item.text);
    const pictures = sent.some((a) => a.kind === "image") || markers.paths.length > 0;
    const above = pictures ? THUMBNAIL_ROW : sent.length || markers.lost ? ATTACHMENT_CHIPS : 0;
    return above + BUBBLE_PADDING * 2 + text + META_LINE;
  }
  const text = "text" in item ? item.text : "";
  // A reply's pictures take their placeholder's height each (ui/MarkdownMedia.tsx), not a line.
  const pictures = text.includes("![") ? (text.match(MARKDOWN_PICTURE)?.length ?? 0) : 0;
  return Math.min(600, 40 + text.length / 4) + pictures * PICTURE_PLACEHOLDER;
}

/** The lines a string wraps to in the lane, near enough for an estimate. */
function lines(text: string, perLine: number): number {
  return Math.max(1, Math.ceil(text.length / perLine));
}

/** The transcript's vertical rhythm (docs/design.md › Type). */
const FLOW_GAP = 4;
const FOLD_GAP = 8;
const ITEM_GAP = 12;
const FOOTER_GAP = 16;
const TURN_GAP = 28;

/** A step of the work: one line of the turn's process, not its answer. */
export function flowRow(row: Row | undefined): boolean {
  if (!row) return false;
  if (row.activity || row.liveThought || row.group || row.agents || row.threads) return true;
  if (row.item && htmlRenderOf(row.item) !== undefined) return false;
  return row.item?.kind === "tool" || row.item?.kind === "thought";
}

/**
 * The air above a row, from the transcript's rhythm (above): a turn starts and a footer ends on the
 * wide gap, the steps of the work sit tight, and the first line under a divider takes the narrow
 * gap. The rows draw it and so does `estimateSize`, because a row that mounts with a size that
 * leaves this out measures a gap taller a frame later — and the pinned transcript takes that
 * difference back in one step, moving every row above it, the message just sent included.
 */
/** A divider the app woke the thread with: a run of them reads as one list. */
export function isWakeRow(row: Row | undefined): boolean {
  return row?.item?.kind === "user" && !!row.item.wake;
}

/** A sent message bubble (not a wake or post-compaction continuation divider). */
export function isUserBubble(row: Row | undefined): boolean {
  return row?.item?.kind === "user" && !row.item.wake && !row.item.continued;
}

/** Binary-searches the current reading turn and last on-screen turn against virtualizer offsets. */
export function visibleTurnRange(
  turns: readonly { row: number }[],
  starts: readonly { start: number }[],
  reading: number,
  bottom: number,
): { at: number; onScreen: number } {
  let lo = 0;
  let hi = turns.length - 1;
  let at = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = starts[turns[mid]!.row]?.start;
    if (start === undefined) hi = mid - 1;
    else if (start + 16 <= reading) {
      at = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  lo = at;
  hi = turns.length - 1;
  let onScreen = at;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = starts[turns[mid]!.row]?.start;
    if (start === undefined || start >= bottom) hi = mid - 1;
    else {
      onScreen = mid;
      lo = mid + 1;
    }
  }
  return { at, onScreen };
}

export function rowGap(rows: readonly Row[], index: number): number {
  if (index <= 0 || rows[index]?.linked || rows[index]?.settled) return 0;
  if (isWakeRow(rows[index]) && (isWakeRow(rows[index - 1]) || rows[index - 1]?.item?.kind === "turnEnd"))
    return FLOW_GAP;
  if (rows[index]?.item?.kind === "turnEnd" && isWakeRow(rows[index + 1])) return FLOW_GAP;
  if (rows[index]?.working && (rows[index - 1]?.activity || rows[index - 1]?.liveThought)) return FLOW_GAP;
  if ((rows[index]?.activity || rows[index]?.liveThought) && rows[index - 1]?.working) return FLOW_GAP;
  if (rows[index]?.inFold && (rows[index - 1]?.fold || rows[index - 1]?.inFold)) return FLOW_GAP;
  const item = rows[index]?.item;
  const prev = rows[index - 1]?.item;
  if (flowRow(rows[index]) && (flowRow(rows[index - 1]) || rows[index - 1]?.fold)) return FLOW_GAP;
  if (rows[index - 1]?.fold) {
    if (isUserBubble(rows[index])) return item?.kind === "user" && item.steered ? FOOTER_GAP : TURN_GAP;
    return FOLD_GAP;
  }
  if (item?.kind === "turnEnd" && prev?.kind === "assistant") return FOOTER_GAP;
  if ((prev?.kind === "notice" && prev.tone === "info") || prev?.kind === "user") return ITEM_GAP;
  return isUserBubble(rows[index]) ? TURN_GAP : ITEM_GAP;
}
