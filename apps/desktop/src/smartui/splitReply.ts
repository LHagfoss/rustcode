import { isDirective } from "./directives";

export type Segment =
  | { kind: "markdown"; text: string }
  | { kind: "details"; summary: string; text: string }
  | { kind: "ui"; source: string; complete: boolean; index: number }
  | { kind: "model"; source: string; complete: boolean; index: number }
  | { kind: "viz"; source: string; complete: boolean; index: number };

/** A fence line as Markdown reads it: any indent, and inside a blockquote's `>` markers. */
type Fence = { depth: number; indent: number; mark: string; at: number; info: string };

/** The line's fence, or null: its blockquote depth, the indent in front of it and its info string. */
function fenceOf(line: string): Fence | null {
  const quote = /^(?: {0,3}>[ \t]?)*/.exec(line)?.[0] ?? "";
  const body = line.slice(quote.length);
  const match = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(body);
  if (!match) return null;
  const info = match[3]!.trim();
  if (match[2]![0] === "`" && info.includes("`")) return null;
  return {
    depth: (quote.match(/>/g) ?? []).length,
    indent: match[1]!.length,
    mark: match[2]!,
    at: quote.length + match[1]!.length,
    info,
  };
}

const UI_INFO = /^rustcode-ui\b(?:\s+v(\d+))?(?=$|[\s:])/i;
const VIZ_INFO = /^rustcode-viz\b/i;

/** The view a fence's info string opens: `rustcode-ui`, its `v1` and any words after them; another version stays Markdown. */
function kindOf(info: string): "ui" | "viz" | "model" | null {
  if (info === "rustcode-3d") return "model";
  const ui = UI_INFO.exec(info);
  if (ui && (ui[1] === undefined || ui[1] === "1")) return "ui";
  return VIZ_INFO.test(info) ? "viz" : null;
}

/** One line of a block's body: the blockquote markers and the fence's own indent come off. */
function inside(line: string, open: Fence): string {
  let out = line;
  for (let i = 0; i < open.depth; i++) out = out.replace(/^ {0,3}>[ \t]?/, "");
  const lead = /^[ \t]*/.exec(out)![0].length;
  return out.slice(Math.min(lead, open.indent));
}

/** Whether a line ends the block: the same fence at the same blockquote depth, longer or equal, and nothing after it. */
function closes(candidate: Fence | null, open: Fence): boolean {
  return (
    candidate !== null &&
    !candidate.info &&
    candidate.depth === open.depth &&
    candidate.mark[0] === open.mark[0] &&
    candidate.mark.length >= open.mark.length
  );
}

/** Split a reply at its `rustcode-ui v1` and `rustcode-viz` fences, wherever Markdown draws them. */
export function splitReply(text: string, done = true): Segment[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Segment[] = [];
  let markdown: string[] = [];
  let block = 0;
  let details: { start: number; offset: number; summary: string } | undefined;
  const flush = () => {
    details = undefined;
    if (markdown.join("").trim()) out.push({ kind: "markdown", text: markdown.join("\n") });
    markdown = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = fenceOf(line);
    if (!open && /^ {0,3}<details>/i.test(line)) {
      const header = /^ {0,3}<details>\s*<summary>([^<>]+)<\/summary>\s*$/i;
      const sameLine = header.exec(line);
      const summary = (sameLine ?? header.exec(line + "\n" + lines[i + 1]))?.[1]?.trim();
      if (summary) {
        details = { start: markdown.length, offset: sameLine ? 1 : 2, summary };
        markdown.push(line);
        if (!sameLine) markdown.push(lines[++i]!);
        continue;
      }
    }
    if (details && /^ {0,3}<\/details>\s*$/i.test(line)) {
      const { start, offset, summary } = details;
      const body = markdown.splice(start);
      flush();
      out.push({
        kind: "details",
        summary,
        text: body
          .slice(offset)
          .join("\n")
          .replace(/^\n+|\n+$/g, ""),
      });
      continue;
    }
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
    const kind = kindOf(open.info);
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (closes(fenceOf(lines[j]!), open)) {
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
    const glued = end < 0 ? gluedClose(lines, i + 1, open) : null;
    if (glued) {
      const body = lines.slice(i + 1, glued.line).map((bodyLine) => inside(bodyLine, open));
      out.push({ kind, source: body.join("\n"), complete: true, index: block++ });
      lines[glued.line] = glued.rest;
      i = glued.line - 1;
      continue;
    }
    const body = lines.slice(i + 1, end < 0 ? lines.length : end).map((bodyLine) => inside(bodyLine, open));
    out.push({ kind, source: body.join("\n"), complete: end >= 0, index: block++ });
    i = end < 0 ? lines.length : end;
  }
  flush();
  return out;
}

/**
 * Detect a view's closing fence when the next reply's text ran onto the same
 * line, so the block still closes cleanly instead of rendering as raw source.
 */
function gluedClose(lines: string[], from: number, open: Fence): { line: number; rest: string } | null {
  for (let j = from; j < lines.length; j++) {
    const fence = fenceOf(lines[j]!);
    const same = fence && closes({ ...fence, info: "" }, open);
    if (fence && same) return { line: j, rest: lines[j]!.slice(fence.at + fence.mark.length) };
  }
  return null;
}

function shorthandEnd(lines: string[], start: number): number {
  let i = start + 1;
  while (i < lines.length) {
    if (fenceOf(lines[i]!)) return i;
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
