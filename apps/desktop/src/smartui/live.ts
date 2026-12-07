/**
 * Live data in Smart UI views (docs/smart-ui.md, "Live data"). A page cannot
 * load anything itself, so it asks the app: `rustcode.read(source, params)`
 * answers once, `rustcode.live(source, params, callback, everyMs)` keeps
 * answering. Each source is an adapter from a name to one read-only engine
 * method. `LiveFeed` polls only while the view is active: in sight, in the
 * open thread, in a visible window. Out of sight nothing is asked, and a view
 * that comes back is answered at once.
 */

import { Method } from "../acp/types";

/** The fastest a live source refreshes: once a second. */
export const MIN_EVERY = 1000;
/** How often a source refreshes when the view names no interval. */
export const DEFAULT_EVERY = 5000;
/** Live sources one page may keep open at once. */
export const MAX_WATCHES = 8;
/** One-shot reads one page may have waiting at once. */
export const MAX_READS = 8;
/** The most rows a view's query may ask for. */
export const MAX_ROWS = 500;

export type LiveRequest = { method: string; params: Record<string, unknown> };
type Params = Record<string, unknown>;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * The sources a view may read. Each turns the page's params into one engine
 * request, or into a reason the page is told.
 */
export const LIVE_SOURCES: Record<string, (params: Params) => LiveRequest | string> = {
  query(params) {
    const sql = text(params.sql);
    if (!sql) return "query needs { sql }";
    const asked = Number(params.limit);
    const limit = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), MAX_ROWS) : 100;
    return { method: Method.dataQuery, params: { sql, limit } };
  },
  usage(params) {
    const groupBy = text(params.groupBy) || "harness";
    const since = text(params.since);
    return { method: Method.dataUsage, params: since ? { groupBy, since } : { groupBy } };
  },
};

/** The request a source and its params make, or the reason there is none. */
export function liveRequest(source: unknown, params: unknown): LiveRequest | string {
  const name = text(source);
  const adapter = Object.hasOwn(LIVE_SOURCES, name) ? LIVE_SOURCES[name] : undefined;
  if (!adapter) return `unknown live source "${name}" (known: ${Object.keys(LIVE_SOURCES).join(", ")})`;
  const plain = params && typeof params === "object" && !Array.isArray(params) ? (params as Params) : {};
  return adapter(plain);
}

/** How often a watch refreshes: the page's interval, never under a second. */
export function liveEvery(asked: unknown): number {
  const ms = Number(asked);
  return Number.isFinite(ms) && ms > 0 ? Math.max(MIN_EVERY, Math.round(ms)) : DEFAULT_EVERY;
}

/** What the app tells the page: a value or an error, for one read or watch id. */
export type LiveAnswer = { type: "live-data"; id: string; value?: unknown; error?: string };

type Watch = { request: LiveRequest; every: number; due: number; busy: boolean };
type Read = { id: string; request: LiveRequest };

/**
 * One page's reads and watches. The view tells it when it is active and ticks
 * it; it asks `fetch` only while active, one request at a time per watch, and
 * never more often than each watch's interval.
 */
export class LiveFeed {
  private readonly watches = new Map<string, Watch>();
  private reads: Read[] = [];
  private active = false;
  private closed = false;

  constructor(
    private readonly fetch: (request: LiveRequest) => Promise<unknown>,
    private readonly answer: (message: LiveAnswer) => void,
    private readonly allowed: () => string | null = () => null,
  ) {}

  /** A message from the page: `live-watch`, `live-stop` or `live-read`. */
  receive(
    data: { type?: unknown; id?: unknown; source?: unknown; params?: unknown; every?: unknown },
    now: number,
  ) {
    const id = typeof data.id === "string" ? data.id.slice(0, 64) : "";
    if (!id) return;
    if (data.type === "live-stop") {
      this.watches.delete(id);
      return;
    }
    const request = liveRequest(data.source, data.params);
    if (typeof request === "string") return this.fail(id, request);
    if (data.type === "live-watch") {
      if (!this.watches.has(id) && this.watches.size >= MAX_WATCHES)
        return this.fail(id, `a view keeps at most ${MAX_WATCHES} live sources`);
      this.watches.set(id, { request, every: liveEvery(data.every), due: now, busy: false });
    } else if (data.type === "live-read") {
      if (this.reads.length >= MAX_READS) return this.fail(id, `a view waits on at most ${MAX_READS} reads`);
      this.reads.push({ id, request });
    } else return;
    this.tick(now);
  }

  /** Whether the reader can see the view now; becoming active refreshes every watch at once. */
  setActive(active: boolean, now: number) {
    if (active === this.active) return;
    this.active = active;
    if (!active) return;
    for (const watch of this.watches.values()) watch.due = now;
    this.tick(now);
  }

  get isActive() {
    return this.active;
  }

  get watching() {
    return this.watches.size;
  }

  /** Ask for what is due. Nothing is asked while the view is inactive. */
  tick(now: number) {
    if (!this.active || this.closed) return;
    const reads = this.reads;
    this.reads = [];
    for (const read of reads) this.run(read.id, read.request);
    for (const [id, watch] of this.watches) {
      if (watch.busy || now < watch.due) continue;
      watch.busy = true;
      watch.due = now + watch.every;
      void this.run(id, watch.request).finally(() => {
        watch.busy = false;
      });
    }
  }

  /** The page is gone: answers still in flight are dropped. */
  close() {
    this.closed = true;
    this.watches.clear();
    this.reads = [];
  }

  private fail(id: string, error: string) {
    this.answer({ type: "live-data", id, error });
  }

  private async run(id: string, request: LiveRequest) {
    const refused = this.allowed();
    if (refused) return this.fail(id, refused);
    try {
      const value = await this.fetch(request);
      if (!this.closed) this.answer({ type: "live-data", id, value });
    } catch (error) {
      if (!this.closed) this.fail(id, error instanceof Error ? error.message : String(error));
    }
  }
}

/**
 * The page's half, spliced into the runtime before `rustcode` is frozen: it
 * defines `live` (spread into `rustcode`) and binds `[data-rc-live]` elements.
 * A `table[data-rc-live]` is filled with the query's columns and rows; any
 * other element shows the first value of the first row.
 */
export const LIVE_RUNTIME = `
  let liveSeq = 0;
  const liveWatches = new Map();
  const liveReads = new Map();
  const live = {
    read(source, params) {
      const id = "r" + (++liveSeq);
      return new Promise((resolve, reject) => {
        liveReads.set(id, { resolve, reject });
        post({ type: "live-read", id, source: String(source), params: params || {} });
      });
    },
    live(source, params, callback, every) {
      if (typeof params === "function") { every = callback; callback = params; params = {}; }
      if (typeof callback !== "function") return () => undefined;
      const id = "w" + (++liveSeq);
      liveWatches.set(id, callback);
      post({ type: "live-watch", id, source: String(source), params: params || {}, every: Number(every) || 0 });
      return () => { if (liveWatches.delete(id)) post({ type: "live-stop", id }); };
    },
  };
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== parent || !data || data.rc !== token || data.type !== "live-data") return;
    const read = liveReads.get(data.id);
    if (read) {
      liveReads.delete(data.id);
      if (data.error) read.reject(new Error(data.error)); else read.resolve(data.value);
      return;
    }
    const callback = liveWatches.get(data.id);
    if (!callback) return;
    try { callback(data.error ? null : data.value, data.error || null); }
    catch (e) { setTimeout(() => { throw e; }); }
  });
  const liveCell = (value) => value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  const liveFill = (el, answer, error) => {
    el.toggleAttribute("data-rc-live-error", !!error);
    if (error) { el.title = error; return; }
    el.removeAttribute("title");
    const columns = (answer && answer.columns) || [];
    const rows = (answer && answer.rows) || [];
    if (el.tagName !== "TABLE") {
      const first = rows[0];
      el.textContent = first == null ? "" : liveCell(Array.isArray(first) ? first[0] : first[columns[0]]);
      return;
    }
    const head = document.createElement("thead");
    const tr = head.insertRow();
    for (const column of columns) { const th = document.createElement("th"); th.textContent = column; tr.appendChild(th); }
    const body = document.createElement("tbody");
    for (const row of rows) {
      const line = body.insertRow();
      columns.forEach((column, at) => { line.insertCell().textContent = liveCell(Array.isArray(row) ? row[at] : row[column]); });
    }
    el.replaceChildren(head, body);
  };
  document.addEventListener("DOMContentLoaded", () => {
    for (const el of document.querySelectorAll("[data-rc-live]")) {
      const every = Number(el.getAttribute("data-rc-every")) * 1000 || 0;
      const limit = Number(el.getAttribute("data-rc-limit")) || undefined;
      live.live("query", { sql: el.getAttribute("data-rc-live"), limit }, (answer, error) => liveFill(el, answer, error), every);
    }
  });
`;
