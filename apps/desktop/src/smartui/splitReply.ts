import { isDirective } from "./directives";

export type Segment =
  | { kind: "markdown"; text: string }
  | { kind: "ui"; source: string; complete: boolean; index: number }
  | { kind: "viz"; source: string; complete: boolean; index: number };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*(.*?)\s*$/;

/** The info string that runs: `rustcode-ui v1`, or without its version, which agents leave off. */
const UI_INFO = /^rustcode-ui(?:\s+v1)?$/i;

/** Split a reply at its `rustcode-ui v1` and `rustcode-viz` fences. */
export function splitReply(text: string, done = true): Segment[] {
  const lines = text.split("\n");
  const out: Segment[] = [];
  let markdown: string[] = [];
  let block = 0;
  const flush = () => {
    if (markdown.join("").trim()) out.push({ kind: "markdown", text: markdown.join("\n") });
    markdown = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = FENCE_OPEN.exec(line);
    if (!open && isDirective(line)) {
      const end = shorthandEnd(lines, i);
      const body = lines.slice(i, end).join("\n");
      const complete = done || end < lines.length;
      const last = out[out.length - 1];
      if (!markdown.join("").trim() && last?.kind === "ui" && last.complete) {
        markdown = [];
        out[out.length - 1] = { ...last, source: `${last.source}\n\n${body}`, complete };
      } else {
        flush();
        out.push({ kind: "ui", source: body, complete, index: block++ });
      }
      i = end - 1;
      continue;
    }
    if (!open) {
      markdown.push(line);
      continue;
    }
    const fence = open[1]!;
    const info = open[2]!;
    const kind = UI_INFO.test(info) ? "ui" : info === "rustcode-viz" ? "viz" : null;
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[j]!);
      if (close && close[1]![0] === fence[0] && close[1]!.length >= fence.length) {
        end = j;
        break;
      }
    }
    if (!kind) {
      const stop = end < 0 ? lines.length : end + 1;
      markdown.push(...lines.slice(i, stop));
      i = stop - 1;
      continue;
    }
    flush();
    const glued = end < 0 ? gluedClose(lines, i + 1, fence) : null;
    if (glued) {
      out.push({ kind, source: lines.slice(i + 1, glued.line).join("\n"), complete: true, index: block++ });
      lines[glued.line] = glued.rest;
      i = glued.line - 1;
      continue;
    }
    const body = lines.slice(i + 1, end < 0 ? lines.length : end).join("\n");
    out.push({ kind, source: body, complete: end >= 0, index: block++ });
    i = end < 0 ? lines.length : end;
  }
  flush();
  return out;
}

/**
 * Detect a view's closing fence when the next reply's text ran onto the same
 * line, so the block still closes cleanly instead of rendering as raw source.
 */
function gluedClose(lines: string[], from: number, fence: string): { line: number; rest: string } | null {
  for (let j = from; j < lines.length; j++) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[j]!);
    if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length && m[2]!.trim()) {
      return { line: j, rest: m[2]! };
    }
  }
  return null;
}

function shorthandEnd(lines: string[], start: number): number {
  let i = start + 1;
  while (i < lines.length) {
    if (FENCE_OPEN.test(lines[i]!)) return i;
    if (lines[i]!.trim()) {
      i++;
      continue;
    }
    let next = i;
    while (next < lines.length && !lines[next]!.trim()) next++;
    if (next >= lines.length || !isDirective(lines[next]!)) return i;
    i = next;
  }
  return i;
}
