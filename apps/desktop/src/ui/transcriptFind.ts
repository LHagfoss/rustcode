import { statusReply } from "../state/delegateStatus";
import type { TranscriptItem } from "../state/thread";

/** Whether the reader has text marked: following the stream would scroll it away. */
export function selecting(): boolean {
  const s = window.getSelection();
  return !!s && s.rangeCount > 0 && !s.isCollapsed;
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
      return `${item.title} ${item.summary ?? ""} ${item.detail ?? ""} ${item.output ?? ""}`;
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
export function findTextMatches(raw: string, query: string): TextMatchRange[] {
  const needle = query.toLowerCase();
  if (!raw || !needle) return [];
  const quick = raw.toLowerCase();
  if (!quick.includes(needle)) return [];

  const starts: number[] = [];
  const ends: number[] = [];
  let folded = "";
  for (let i = 0; i < raw.length; ) {
    const cp = raw.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const lower = raw.slice(i, i + step).toLowerCase();
    for (let k = 0; k < lower.length; k++) {
      starts.push(i);
      ends.push(i + step);
    }
    folded += lower;
    i += step;
  }

  const out: TextMatchRange[] = [];
  let at = folded.indexOf(needle);
  while (at >= 0) {
    const endIdx = at + needle.length - 1;
    const start = starts[at];
    const end = ends[endIdx];
    if (start !== undefined && end !== undefined && start <= end && end <= raw.length) {
      out.push({ start, end });
    }
    at = folded.indexOf(needle, at + needle.length);
  }
  return out;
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
