import { clip } from "../lib/clip";
import { stripAnsi } from "../lib/toolOutput";
import { statusReply } from "../state/delegateStatus";
import type { TranscriptItem } from "../state/thread";

let selectionTracked = false;
let selectionDirty = true;
let hasActiveSelection = false;

function readSelection(): boolean {
  const s = window.getSelection();
  return !!s && s.rangeCount > 0 && !s.isCollapsed;
}

function trackSelection(): void {
  if (selectionTracked || typeof document === "undefined" || typeof document.addEventListener !== "function")
    return;
  selectionTracked = true;
  document.addEventListener("selectionchange", () => {
    selectionDirty = true;
  });
}

/** Whether the reader has text marked: following the stream would scroll it away. */
export function selecting(): boolean {
  trackSelection();
  if (!selectionTracked) return readSelection();
  if (selectionDirty) {
    hasActiveSelection = readSelection();
    selectionDirty = false;
  }
  return hasActiveSelection;
}

/** The words a row offers find-in-thread. */
export function searchable(item: TranscriptItem): string {
  switch (item.kind) {
    case "user":
    case "assistant":
    case "thought":
    case "notice":
      return item.text;
    case "status":
      return statusReply(item.rows);
    case "question":
      return `${item.header ?? ""} ${item.text} ${item.answer}`;
    case "tool":
      return `${item.title} ${item.summary ?? ""} ${item.detail ?? ""} ${stripAnsi(item.output ?? "")}`;
    default:
      return "";
  }
}

/** UTF-16 offset range `[start, end)` in an original text node. */
export interface TextMatchRange {
  start: number;
  end: number;
}

/**
 * Finds case-insensitive matches of `query` in `raw`, mapping folded `.toLowerCase()` offsets back
 * to original UTF-16 indices so expanding characters like `İ` (`i\u0307`) never shift or overrun
 * `Range.setStart`/`setEnd`.
 */
export function findTextMatches(raw: string, query: string, limit = Infinity): TextMatchRange[] {
  const needle = query.toLowerCase();
  if (!raw || !needle) return [];
  const folded = raw.toLowerCase();
  let before = 0;
  let original = 0;
  let lower = 0;
  const offset = (index: number, end = false) => {
    if (folded.length === raw.length) return index;
    while (lower < index) {
      const char = String.fromCodePoint(raw.codePointAt(original)!);
      lower += char.toLowerCase().length;
      before = original;
      original += char.length;
    }
    return !end && lower > index ? before : original;
  };
  const out: TextMatchRange[] = [];
  let at = folded.indexOf(needle);
  while (at >= 0) {
    const start = offset(at);
    const end = offset(at + needle.length, true);
    out.push({ start, end });
    if (out.length === limit) break;
    at = folded.indexOf(needle, at + needle.length);
  }
  return out;
}

export function outputExcerpt(output: string, query: string) {
  const text = stripAnsi(output);
  const hit = findTextMatches(text, query, 1)[0];
  if (!hit) return;
  const start = Math.max(text.lastIndexOf("\n", hit.start - 1) + 1, clip(text, hit.start - 64).length);
  const end = text.indexOf("\n", hit.end);
  const line = text.slice(start, end < 0 ? undefined : end);
  const excerpt = clip(line, hit.end - start + 64);
  return (start && text[start - 1] !== "\n" ? "…" : "") + excerpt + (excerpt.length < line.length ? "…" : "");
}

/** Marks every visible occurrence of `query` with the CSS highlight `rc-find` (current one: `rc-find-current`). */
export function paintMatches(root: HTMLElement | null, query: string, current: HTMLElement | null) {
  const highlights = (globalThis.CSS as unknown as { highlights?: Map<string, unknown> })?.highlights;
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (!highlights || !HighlightCtor) return;
  highlights.delete("rc-find");
  highlights.delete("rc-find-current");
  if (!root || !query) return;
  const all: Range[] = [];
  const mine: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const raw = node.nodeValue ?? "";
    for (const match of findTextMatches(raw, query)) {
      const range = document.createRange();
      range.setStart(node, match.start);
      range.setEnd(node, match.end);
      (current?.contains(node) ? mine : all).push(range);
    }
  }
  highlights.set("rc-find", new HighlightCtor(...all));
  highlights.set("rc-find-current", new HighlightCtor(...mine));
}
