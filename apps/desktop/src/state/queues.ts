// The queue a thread keeps across restarts: the messages and wakes waiting on it, in the order they
// will run, written to app storage while the app runs and read back when the thread is opened again
// (state/host.ts). Bounded like drafts: a queue is a handful of messages, not a transcript, and one
// row nobody could read back is not worth a web view's whole storage.
//
// An id that left a queue is recorded as sent, so a restart between sending a row and writing the
// queue back cannot deliver it twice: the same id is never restored.
//
// No React and no I/O here, so the store wiring and the tests share it.

import type { ComposeExtras } from "./compose";
import type { QueuedPrompt } from "./thread";

/** Where the book lives in app storage. */
export const QUEUES_KEY = "rustcode.queues";
/** A row's text over this is not kept: a paste that big is not a message anyone queued to read. */
export const MAX_ROW_TEXT = 100 * 1024;
/** Maximum extras size in the localStorage fallback. */
export const MAX_ROW_EXTRAS = 64 * 1024;
/** At most this many rows per thread are kept; the head is kept, since it runs next. */
export const MAX_ROWS = 50;
/** At most this many threads keep a queue; the one queued longest ago goes first. */
export const MAX_THREADS = 100;
/** At most this many sent ids are remembered, newest last. */
export const MAX_ACKED = 200;

/** One message waiting on a thread, as it is kept. */
export interface QueueRow {
  id: string;
  dispatch_pending?: boolean;
  follow_up_delivery?: boolean;
  text: string;
  /** `wake` is the app's own turn for its children; `user` is everything else, a link message too. */
  kind: "user" | "wake";
  /** When it was queued. The order is the array's; this is what the row says about itself. */
  created_at: number;
  /** What went with the text (a command, link chips, pictures). */
  extras?: ComposeExtras;
  /**
   * It had extras too big to keep: the text came through a restart without them, so the queue is
   * held when it is put back (state/host.ts) rather than sending a message missing its pictures.
   */
  extrasLost?: boolean;
  fromView?: boolean;
  /** Delivered for another thread (orchestration link id). */
  link?: string;
  /**
   * The app's own restart resume (`store.ts` `resumeInterrupted`), with the links the quit severed:
   * present even when empty, so a resume waiting behind a turn outlives the window it was queued in.
   */
  resume?: string[];
  /** The thread that queued it for this one; absent is the user's own (or an older build's). */
  from?: string;
  /** The links a wake reports, and of those the ones that wait on the user. */
  wakeLinks?: string[];
  wakeAsking?: string[];
  /** It stops the turn it waits behind instead of waiting for the next one. */
  restart?: boolean;
}

/** Queued rows per thread id, in the order they will run, and the ids already sent. */
export interface QueueBook {
  threads: Record<string, QueueRow[]>;
  acked: string[];
  heldThreads?: string[];
}

export const emptyQueues = (): QueueBook => ({ threads: {}, acked: [] });

const isRow = (value: unknown, keepAttachments: boolean): value is QueueRow => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Partial<QueueRow>;
  return (
    typeof row.id === "string" &&
    !!row.id &&
    typeof row.text === "string" &&
    // A message that is only its attachments has no text: it is kept by what rides with it.
    (row.text.length > 0 || !!row.extras || row.extrasLost === true) &&
    (keepAttachments || row.text.length <= MAX_ROW_TEXT) &&
    (row.kind === "user" || row.kind === "wake")
  );
};

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : undefined;

/** A parsed book: readable rows only, in the order they were kept, bounded. */
export function parseQueueBook(raw: string | null): QueueBook {
  if (!raw) return emptyQueues();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // A book that is not JSON (an older build, a hand edit) starts empty.
    return emptyQueues();
  }
  return readQueueBook(value, false);
}

export function readQueueBook(value: unknown, keepAttachments = true): QueueBook {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyQueues();
  const { threads, acked, heldThreads } = value as {
    threads?: unknown;
    acked?: unknown;
    heldThreads?: unknown;
  };
  const rows: Record<string, QueueRow[]> = {};
  if (threads && typeof threads === "object" && !Array.isArray(threads)) {
    for (const [id, list] of Object.entries(threads as Record<string, unknown>)) {
      if (!id || !Array.isArray(list)) continue;
      const kept = list
        .filter((row) => isRow(row, keepAttachments))
        .map((row) => ({
          ...row,
          created_at: typeof row.created_at === "number" ? row.created_at : 0,
          // A row an older build wrote has no owner, so no caller may touch it.
          from: typeof row.from === "string" && row.from ? row.from : undefined,
          dispatch_pending: row.dispatch_pending === true ? true : undefined,
          follow_up_delivery: row.follow_up_delivery === true ? true : undefined,
          wakeLinks: strings(row.wakeLinks),
          wakeAsking: strings(row.wakeAsking),
          resume: strings(row.resume),
          extrasLost: row.extrasLost === true ? true : undefined,
        }));
      if (kept.length) rows[id] = kept;
    }
  }
  return persistable({ threads: rows, acked: strings(acked) ?? [], heldThreads: strings(heldThreads) });
}

/** A queued item as the row that keeps it, or null when it is too big to keep and read back. */
export function rowOf(
  item: QueuedPrompt,
  now: number,
  created?: number,
  keepAttachments = false,
): QueueRow | null {
  const text = item.text;
  if ((!keepAttachments && text.length > MAX_ROW_TEXT) || (!text.length && !item.extras)) return null;
  const row: QueueRow = {
    id: item.id,
    text,
    kind: item.wake ? "wake" : "user",
    created_at: created ?? item.queuedAt ?? now,
  };
  if (item.dispatchPending) row.dispatch_pending = true;
  if (item.followUpDelivery) row.follow_up_delivery = true;
  if (item.extras) {
    if (keepAttachments || JSON.stringify(item.extras).length <= MAX_ROW_EXTRAS) row.extras = item.extras;
    else row.extrasLost = true;
  }
  if (item.fromView) row.fromView = true;
  if (item.link) row.link = item.link;
  if (item.resume) row.resume = [...item.resume];
  if (item.from) row.from = item.from;
  if (item.wakeLinks?.length) row.wakeLinks = [...item.wakeLinks];
  if (item.wakeAsking?.length) row.wakeAsking = [...item.wakeAsking];
  if (item.restart) row.restart = true;
  return row;
}

/** A thread's queue as rows, keeping each row's first `created_at` when it waited before. */
export function rowsOf(
  queue: readonly QueuedPrompt[],
  now: number,
  previous: readonly QueueRow[] = [],
  keepAttachments = false,
): QueueRow[] {
  const before = new Map(previous.map((row) => [row.id, row.created_at]));
  const rows: QueueRow[] = [];
  for (const item of queue) {
    const row = rowOf(item, now, before.get(item.id), keepAttachments);
    if (row) rows.push(row);
  }
  return rows;
}

/** The queued items a thread kept, without the ids it already sent. */
export function queueOf(rows: readonly QueueRow[], acked: readonly string[] = []): QueuedPrompt[] {
  const sent = new Set(acked);
  const out: QueuedPrompt[] = [];
  for (const row of rows) {
    if (sent.has(row.id)) continue;
    const item: QueuedPrompt = { id: row.id, text: row.text };
    if (row.dispatch_pending) item.dispatchPending = true;
    if (row.follow_up_delivery) item.followUpDelivery = true;
    if (row.extras) item.extras = row.extras;
    if (row.fromView) item.fromView = true;
    if (row.link) item.link = row.link;
    if (row.resume) item.resume = row.resume;
    if (row.from) {
      item.from = row.from;
      item.queuedAt = row.created_at;
    }
    if (row.kind === "wake") item.wake = true;
    if (row.wakeLinks?.length) item.wakeLinks = row.wakeLinks;
    if (row.wakeAsking?.length) item.wakeAsking = row.wakeAsking;
    if (row.restart) item.restart = true;
    out.push(item);
  }
  return out;
}

/** The rows a thread still has to run: what it kept, less the ones already sent. */
export function pendingRows(book: QueueBook, id: string): QueueRow[] {
  const sent = new Set(book.acked);
  return (book.threads[id] ?? []).filter((row) => !sent.has(row.id));
}

/**
 * The book with one thread's queue written. A row that was there and is not any more was sent or
 * dropped: its id is recorded as sent, so a restart cannot restore it (nothing is ever delivered
 * twice), and the record is trimmed to {@link MAX_ACKED}. A thread with nothing left keeps no entry,
 * and the thread goes to the newest end so the cap drops the one queued longest ago.
 */
export function withQueue(
  book: QueueBook,
  id: string,
  queue: readonly QueuedPrompt[],
  now: number,
  held?: boolean,
  keepAttachments = false,
): QueueBook {
  const previous = book.threads[id] ?? [];
  const rows = rowsOf(queue, now, previous, keepAttachments);
  const here = new Set(rows.map((row) => row.id));
  const gone = previous.filter((row) => !here.has(row.id)).map((row) => row.id);
  const { [id]: _was, ...rest } = book.threads;
  const acked = [...book.acked.filter((x) => !gone.includes(x)), ...gone].slice(-MAX_ACKED);
  const threads = rows.length ? { ...rest, [id]: rows } : rest;
  const heldThreads = (book.heldThreads ?? []).filter((threadId) => threadId !== id);
  if (held && rows.length) heldThreads.push(id);
  return { threads, acked, ...(heldThreads.length ? { heldThreads } : {}) };
}

export function mergeQueueChanges(saved: QueueBook, before: QueueBook, after: QueueBook): QueueBook {
  const threads = { ...saved.threads };
  const heldThreads = new Set(saved.heldThreads);
  const previousHolds = new Set(before.heldThreads);
  const previouslyAcked = new Set(before.acked);
  const acked = new Set([...saved.acked, ...after.acked.filter((id) => !previouslyAcked.has(id))]);
  const holds = new Set(after.heldThreads);
  for (const id of new Set([...Object.keys(before.threads), ...Object.keys(after.threads)])) {
    const previous = before.threads[id];
    const updated = after.threads[id];
    if (previous === updated) continue;
    const seen = new Set([...(previous ?? []), ...(updated ?? [])].map((row) => row.id));
    const unseen = (saved.threads[id] ?? []).filter((row) => !seen.has(row.id));
    const rows = [...(updated ?? []), ...unseen].filter((row) => !acked.has(row.id));
    delete threads[id];
    if (rows.length) threads[id] = rows;
    if (!rows.length) heldThreads.delete(id);
    else if (holds.has(id) !== previousHolds.has(id)) {
      if (holds.has(id)) heldThreads.add(id);
      else heldThreads.delete(id);
    }
  }
  return { threads, acked: [...acked], heldThreads: [...heldThreads] };
}

/** The book as it goes to storage: bounded rows, threads and sent ids, and nothing unreadable. */
export function persistable(book: QueueBook): QueueBook {
  const entries = Object.entries(book.threads)
    .map(([id, rows]) => [id, rows.slice(0, MAX_ROWS)] as const)
    .filter(([, rows]) => rows.length)
    .slice(-MAX_THREADS);
  const threads = Object.fromEntries(entries);
  const savedHolds = new Set(book.heldThreads);
  const heldThreads = Object.keys(threads).filter((id) => savedHolds.has(id));
  return {
    threads,
    acked: book.acked.slice(-MAX_ACKED),
    ...(heldThreads.length ? { heldThreads } : {}),
  };
}
