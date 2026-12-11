/** How the composer reads a draft's Markdown. The draft stays the exact source; only its drawing changes. */

export type InlineMark = "strong" | "emphasis" | "strike" | "code";

/** A styled run, delimiters included: `open` and `close` are how many characters each side's marker takes. */
export interface InlineSpan {
  mark: InlineMark;
  from: number;
  to: number;
  open: number;
  close: number;
}

export type LineKind =
  | "text"
  | "heading"
  | "bullet"
  | "ordered"
  | "task"
  | "quote"
  | "rule"
  | "fenceOpen"
  | "code"
  | "fenceClose";

export interface DraftLine {
  kind: LineKind;
  from: number;
  text: string;
  /** How many leading characters are Markdown syntax the composer draws instead of showing. */
  prefix: number;
  /** A heading's level, a quote's or a list item's nesting. */
  depth: number;
  /** A list item's own marker (`-`, `3)`), or a fence's. */
  marker: string;
  checked: boolean;
  lang: string;
}

/** Replace `from`–`to` with `insert`, leaving the caret at `caret`. */
export interface DraftEdit {
  from: number;
  to: number;
  insert: string;
  caret: number;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+/;
const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ITEM = /^([ \t]*)([-+*]|\d{1,9}[.)])[ \t]+/;
const TASK = /^([ \t]*)([-+*])[ \t]+\[([ xX])\][ \t]+/;
const QUOTE = /^ {0,3}(?:>[ \t]?)+/;

const MAX_DEPTH = 6;

function depthOf(indent: string): number {
  return Math.min(MAX_DEPTH, Math.floor(indent.replace(/\t/g, "  ").length / 2));
}

function plainLine(text: string, from: number): DraftLine {
  const line = {
    kind: "text",
    from,
    text,
    prefix: 0,
    depth: 0,
    marker: "",
    checked: false,
    lang: "",
  } as const;
  if (RULE.test(text)) return { ...line, kind: "rule" };
  const heading = HEADING.exec(text);
  if (heading) return { ...line, kind: "heading", prefix: heading[0].length, depth: heading[1]!.length };
  const task = TASK.exec(text);
  if (task) {
    return {
      ...line,
      kind: "task",
      prefix: task[0].length,
      depth: depthOf(task[1]!),
      marker: task[2]!,
      checked: task[3] !== " ",
    };
  }
  const item = ITEM.exec(text);
  if (item) {
    const kind = /\d/.test(item[2]!) ? "ordered" : "bullet";
    return { ...line, kind, prefix: item[0].length, depth: depthOf(item[1]!), marker: item[2]! };
  }
  const quote = QUOTE.exec(text);
  if (quote) {
    return { ...line, kind: "quote", prefix: quote[0].length, depth: quote[0].replace(/[^>]/g, "").length };
  }
  return line;
}

/** The draft line by line, each with what Markdown makes of it. */
export function draftLines(text: string): DraftLine[] {
  const out: DraftLine[] = [];
  let from = 0;
  let fence = "";
  let lang = "";
  for (const raw of text.split("\n")) {
    const base = { from, text: raw, prefix: 0, depth: 0, marker: fence, checked: false, lang };
    const open = fence ? null : FENCE_OPEN.exec(raw);
    if (open) {
      fence = open[1]!;
      lang = open[2]!.trim().split(/\s+/)[0] ?? "";
      out.push({ ...base, kind: "fenceOpen", marker: fence, lang });
    } else if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(raw)?.[1];
      const closes = !!close && close[0] === fence[0] && close.length >= fence.length;
      out.push({ ...base, kind: closes ? "fenceClose" : "code" });
      if (closes) fence = "";
    } else {
      out.push(plainLine(raw, from));
    }
    from += raw.length + 1;
  }
  return out;
}

interface Frame {
  char: string;
  length: number;
  mark: InlineMark;
  from: number;
}

const WORD = /[\p{L}\p{N}_]/u;

/**
 * The styled runs of one line. `literal` ranges (URLs, file references, mentions) are never read as
 * Markdown. Emphasis nests but never inside its own kind, after T3 Code's `composer-rich-text.ts`.
 */
export function inlineSpans(
  text: string,
  literal: readonly { from: number; to: number }[] = [],
): InlineSpan[] {
  const spans: InlineSpan[] = [];
  const stack: Frame[] = [];
  let i = 0;
  while (i < text.length) {
    const held = literal.find((range) => i >= range.from && i < range.to);
    if (held) {
      i = held.to;
      continue;
    }
    const char = text[i]!;
    if (char === "\\") {
      i += 2;
      continue;
    }
    let end = i;
    while (text[end] === char) end++;
    if (char === "`") {
      const run = end - i;
      const close = [...text.slice(end).matchAll(/`+/g)].find((m) => m[0].length === run);
      if (close && close.index > 0) {
        const at = end + close.index;
        spans.push({ mark: "code", from: i, to: at + run, open: run, close: run });
        end = at + run;
      }
      i = end;
      continue;
    }
    if (char !== "*" && char !== "_" && char !== "~") {
      i++;
      continue;
    }
    const before = text[i - 1] ?? "";
    const after = text[end] ?? "";
    const word = char === "_";
    const canClose =
      before !== "" &&
      !/\s/.test(before) &&
      !(word && (WORD.test(after) || /^[./]\w/.test(text.slice(end, end + 2))));
    const canOpen = after !== "" && !/\s/.test(after) && !(word && WORD.test(before));
    while (i < end) {
      const left = end - i;
      const fits = (frame: Frame) =>
        frame.char === char && frame.length <= left && frame.from + frame.length < i;
      let at = -1;
      if (canClose) {
        at = stack.findLastIndex((frame) => fits(frame) && frame.length === left);
        if (at < 0) at = stack.findLastIndex(fits);
      }
      const opening = stack[at];
      if (opening) {
        stack.length = at;
        spans.push({
          mark: opening.mark,
          from: opening.from,
          to: i + opening.length,
          open: opening.length,
          close: opening.length,
        });
        i += opening.length;
        continue;
      }
      const length = left >= 2 ? 2 : 1;
      const mark = char === "~" ? "strike" : length === 2 ? "strong" : "emphasis";
      if (!canOpen || (char === "~" && length < 2) || stack.some((frame) => frame.mark === mark)) {
        i = end;
        break;
      }
      stack.push({ char, length, mark, from: i });
      i += length;
    }
  }
  return spans.sort((a, b) => a.from - b.from || b.to - a.to);
}

function lineAt(lines: readonly DraftLine[], offset: number): number {
  return Math.max(
    0,
    lines.findLastIndex((line) => line.from <= offset),
  );
}

const endOf = (line: DraftLine) => line.from + line.text.length;

function insertion(from: number, to: number, insert: string): DraftEdit {
  return { from, to, insert, caret: from + insert.length };
}

function enterInFence(lines: readonly DraftLine[], at: number, start: number, end: number): DraftEdit | null {
  const line = lines[at]!;
  const next = lines[at + 1];
  if (line.kind === "fenceOpen") {
    if (start !== endOf(line)) return null;
    if (next) return insertion(start, end, "\n");
    return { from: start, to: end, insert: `\n\n${line.marker}`, caret: start + 1 };
  }
  if (line.kind === "fenceClose") {
    const duplicate = next?.kind === "fenceOpen" && !next.lang && at + 2 === lines.length;
    return duplicate && start === endOf(line) ? insertion(start, endOf(next), "\n") : null;
  }
  const previous = lines[at - 1];
  if (
    start === end &&
    !line.text &&
    previous?.kind === "code" &&
    !previous.text &&
    (!next || next.kind === "fenceClose")
  ) {
    return insertion(previous.from - 1, next ? endOf(next) : endOf(line), `\n${next?.text ?? line.marker}\n`);
  }
  const indent = /^[ \t]*/.exec(line.text.slice(0, start - line.from))![0];
  return insertion(start, end, `\n${indent}`);
}

/**
 * What Enter writes in a list, a quote or a code block, or null where it does what it always does.
 * A quote goes on only with Shift: a plain Enter there sends.
 */
export function enterEdit(text: string, start: number, end: number, shift: boolean): DraftEdit | null {
  const lines = draftLines(text);
  const at = lineAt(lines, start);
  const line = lines[at]!;
  if (line.kind === "fenceOpen" || line.kind === "code" || line.kind === "fenceClose") {
    return enterInFence(lines, at, start, end);
  }
  if (start !== end || start < line.from + line.prefix) return null;
  const body = line.text.slice(line.prefix).trim();
  if (line.kind === "quote") {
    if (!shift) return null;
    if (!body) return insertion(line.from, endOf(line), "");
    return insertion(start, end, `\n${line.text.slice(0, line.prefix).trimEnd()} `);
  }
  if (line.kind !== "bullet" && line.kind !== "ordered" && line.kind !== "task") return null;
  if (!shift && start !== endOf(line)) return null;
  const indent = /^[ \t]*/.exec(line.text)![0];
  if (!body) {
    if (!indent) return insertion(line.from, endOf(line), "");
    return insertion(line.from, endOf(line), line.text.slice(0, line.prefix).replace(/^(?:\t| {1,2})/, ""));
  }
  let marker = line.marker;
  if (line.kind === "ordered") {
    const digits = marker.slice(0, -1);
    const next = String(Number(digits) + 1).padStart(digits.length, "0");
    if (next.length > 9) return null;
    marker = next + marker.slice(-1);
  }
  return insertion(start, end, `\n${indent}${marker} ${line.kind === "task" ? "[ ] " : ""}`);
}

/** What Tab (or Shift+Tab, `out`) changes in the list items or code lines selected, or null elsewhere. */
export function indentEdits(
  text: string,
  start: number,
  end: number,
  out: boolean,
): { from: number; to: number; insert: string }[] | null {
  const lines = draftLines(text);
  const first = lineAt(lines, start);
  const picked = lines.slice(first, lineAt(lines, end) + 1);
  const item = (line?: DraftLine) =>
    line?.kind === "bullet" || line?.kind === "ordered" || line?.kind === "task";
  const code = picked.every((line) => line.kind === "code");
  if (!code && !picked.every(item)) return null;
  if (!out && !code && !item(lines[first - 1])) return [];
  return picked.flatMap((line) => {
    if (!out) return [{ from: line.from, to: line.from, insert: "  " }];
    const lead = /^(?:\t| {1,2})/.exec(line.text)?.[0].length ?? 0;
    return lead ? [{ from: line.from, to: line.from + lead, insert: "" }] : [];
  });
}

const WRAPS: Record<string, string> = {
  "*": "*",
  _: "_",
  "~": "~",
  "`": "`",
  '"': '"',
  "'": "'",
  "(": ")",
  "[": "]",
  "{": "}",
};

/** What closes a character typed over a selection, so typing it wraps the selection. */
export function wrapCloser(typed: string): string | undefined {
  return Object.hasOwn(WRAPS, typed) ? WRAPS[typed] : undefined;
}
