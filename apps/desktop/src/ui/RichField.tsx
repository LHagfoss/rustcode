import { history, historyKeymap, insertNewline, standardKeymap } from "@codemirror/commands";
import {
  Annotation,
  EditorSelection,
  EditorState,
  type Range,
  StateEffect,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { useLayoutEffect, useRef } from "react";
import type { ComposerFieldElement, FieldEdit } from "../lib/composerField";
import { type DraftLine, draftLines, inlineSpans, wrapCloser } from "../lib/draftMarkdown";
import { FIELD_FADE } from "../lib/fade";
import { highlight, peekHighlight } from "../lib/highlight";
import { type Mention, splitTokens } from "../state/compose";
import { ComposerHint } from "./ComposerHint";
import { mentionPrefix, mentionStyle } from "./mentionStyle";

/** A mention in the field: the transcript's chip, its padding cancelled so typing never shifts it. */
const fieldMention = `${mentionStyle} rc-md-pill`;

export interface RichFieldProps {
  field: React.RefObject<ComposerFieldElement | null>;
  /** Whose draft this is: another one starts with an undo history of its own. */
  draftKey: string;
  value: string;
  mentions?: readonly Mention[];
  readOnly: boolean;
  placeholder?: string;
  describedBy?: string;
  minHeight: number;
  maxHeight: number;
  /** The selection of the plain field this one takes over from, when that had focus. */
  resume: React.RefObject<{ start: number; end: number } | null>;
  /** False when the change is refused: the field goes back to `value`. */
  onChange: (value: string, start: number, end: number) => boolean;
  onSelect: (start: number, end: number) => void;
  onLayout: () => void;
}

const external = Annotation.define<boolean>();
const refresh = StateEffect.define<null>();

const parsed = new WeakMap<Text, DraftLine[]>();

function linesOf(doc: Text): DraftLine[] {
  const held = parsed.get(doc);
  if (held) return held;
  const lines = draftLines(doc.toString());
  parsed.set(doc, lines);
  return lines;
}

function contentStart(doc: Text, offset: number): { from: number; content: number } {
  const line = linesOf(doc)[doc.lineAt(offset).number - 1]!;
  return { from: line.from, content: line.from + line.prefix };
}

class MarkerWidget extends WidgetType {
  constructor(private readonly label: string) {
    super();
  }
  override eq(other: MarkerWidget) {
    return other.label === this.label;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "rc-md-bullet";
    el.setAttribute("aria-hidden", "true");
    el.textContent = this.label;
    return el;
  }
}

class TaskWidget extends WidgetType {
  constructor(private readonly checked: boolean) {
    super();
  }
  override eq(other: TaskWidget) {
    return other.checked === this.checked;
  }
  toDOM(view: EditorView) {
    const gutter = document.createElement("span");
    gutter.className = "rc-md-bullet";
    const box = document.createElement("span");
    box.className = "rc-md-task";
    box.setAttribute("role", "checkbox");
    box.setAttribute("aria-checked", String(this.checked));
    box.textContent = this.checked ? "✓" : "";
    box.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const line = view.state.doc.lineAt(view.posAtDOM(gutter));
      const at = line.from + line.text.indexOf("[") + 1;
      view.dispatch({
        changes: { from: at, to: at + 1, insert: this.checked ? " " : "x" },
        userEvent: "input",
      });
    });
    gutter.append(box);
    return gutter;
  }
}

class LabelWidget extends WidgetType {
  constructor(
    private readonly className: string,
    private readonly label = "",
  ) {
    super();
  }
  override eq(other: LabelWidget) {
    return other.className === this.className && other.label === this.label;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = this.className;
    el.textContent = this.label;
    return el;
  }
  override ignoreEvent() {
    return false;
  }
}

const hidden = Decoration.replace({});
const hiddenMarker = Decoration.replace({});
const BULLETS = ["•", "◦", "▪"];

function lineLook(lines: readonly DraftLine[], i: number): { className: string; style?: string } | null {
  const line = lines[i]!;
  const last = i === lines.length - 1;
  switch (line.kind) {
    case "heading":
      return { className: `rc-md-h rc-md-h${line.depth}${i ? " rc-md-below" : ""}` };
    case "quote":
      return { className: "rc-md-quote", style: `--rc-md-depth:${line.depth}` };
    case "bullet":
    case "ordered":
    case "task": {
      const gutter = line.kind === "ordered" ? `max(1.25rem, ${line.marker.length + 1}ch)` : "1.25rem";
      return { className: "rc-md-item", style: `--rc-md-depth:${line.depth};--rc-md-gutter:${gutter}` };
    }
    case "fenceOpen":
      return { className: `rc-md-code rc-md-code-first${last ? " rc-md-code-last" : ""}` };
    case "code":
      return { className: `rc-md-code${last ? " rc-md-code-last" : ""}` };
    case "fenceClose":
      return { className: "rc-md-code rc-md-code-last" };
    default:
      return null;
  }
}

function prefixWidget(line: DraftLine): Decoration {
  if (line.kind === "bullet") {
    return Decoration.replace({ widget: new MarkerWidget(BULLETS[Math.min(line.depth, 2)]!) });
  }
  if (line.kind === "ordered") return Decoration.replace({ widget: new MarkerWidget(line.marker) });
  if (line.kind === "task") return Decoration.replace({ widget: new TaskWidget(line.checked) });
  return hidden;
}

function decorate(view: EditorView, mentions: readonly Mention[] | undefined): DecorationSet {
  const { doc, selection } = view.state;
  const text = doc.toString();
  const lines = linesOf(doc);
  const touched = (from: number, to: number) =>
    view.hasFocus && selection.ranges.some((range) => range.from <= to && range.to >= from);
  const out: Range<Decoration>[] = [];

  const tokens: { from: number; to: number; className: string }[] = [];
  let offset = 0;
  for (const part of splitTokens(text, mentions)) {
    const length = (part.text ?? part.url ?? part.mention ?? (part.ref === undefined ? "" : `@${part.ref}`))
      .length;
    if (part.text === undefined)
      tokens.push({
        from: offset,
        to: offset + length,
        className:
          part.mention || part.ref !== undefined
            ? fieldMention
            : part.url
              ? "rc-md-token rc-md-url"
              : "rc-md-token",
      });
    offset += length;
  }

  lines.forEach((line, i) => {
    const { from } = line;
    const to = from + line.text.length;
    const look = lineLook(lines, i);
    const held = touched(from, to);
    const shut = line.kind === "fenceClose" && !held;
    if (look) {
      out.push(
        Decoration.line({
          class: shut ? `${look.className} rc-md-fence-shut` : look.className,
          attributes: look.style ? { style: look.style } : undefined,
        }).range(from),
      );
    }
    if (line.kind === "code") return;
    if (line.kind === "fenceOpen" || line.kind === "fenceClose") {
      if (held) out.push(Decoration.mark({ class: "rc-md-marker" }).range(from, to));
      else if (shut) out.push(hidden.range(from, to));
      else {
        out.push(
          Decoration.replace({ widget: new LabelWidget("rc-md-lang", line.lang || "text") }).range(from, to),
        );
      }
      return;
    }
    if (line.kind === "rule") {
      if (held) out.push(Decoration.mark({ class: "rc-md-marker" }).range(from, to));
      else out.push(Decoration.replace({ widget: new LabelWidget("rc-md-rule") }).range(from, to));
      return;
    }
    const body = from + line.prefix;
    if (line.prefix) out.push(prefixWidget(line).range(from, body));
    const literal = tokens.filter((token) => token.from >= body && token.to <= to);
    for (const token of literal) {
      out.push(Decoration.mark({ class: token.className }).range(token.from, token.to));
      if (token.className === fieldMention)
        out.push(Decoration.mark({ class: mentionPrefix }).range(token.from, token.from + 1));
    }
    const inline = inlineSpans(
      line.text.slice(line.prefix),
      literal.map((token) => ({ from: token.from - body, to: token.to - body })),
    );
    for (const span of inline) {
      const start = body + span.from;
      const end = body + span.to;
      const marker = touched(start + 1, end - 1) ? Decoration.mark({ class: "rc-md-marker" }) : hiddenMarker;
      out.push(
        Decoration.mark({ class: `rc-md-${span.mark}` }).range(start, end),
        marker.range(start, start + span.open),
        marker.range(end - span.close, end),
      );
    }
  });
  return Decoration.set(out, true);
}

interface CodeBlock {
  from: number;
  code: string;
  lang: string;
}

function codeBlocks(doc: Text): CodeBlock[] {
  const out: CodeBlock[] = [];
  let open: { from: number; lang: string; lines: string[] } | null = null;
  const end = () => {
    if (open?.lines.length) out.push({ from: open.from, code: open.lines.join("\n"), lang: open.lang });
    open = null;
  };
  for (const line of linesOf(doc)) {
    if (line.kind === "code" && open) open.lines.push(line.text);
    else {
      end();
      if (line.kind === "fenceOpen" && line.lang) {
        open = { from: line.from + line.text.length + 1, lang: line.lang, lines: [] };
      }
    }
  }
  end();
  return out;
}

function paintCode(block: CodeBlock, html: string): Range<Decoration>[] {
  const code = new DOMParser().parseFromString(html, "text/html").querySelector("code");
  if (!code || code.textContent !== block.code) return [];
  const out: Range<Decoration>[] = [];
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  let at = block.from;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const length = node.textContent?.length ?? 0;
    const style = node.parentElement?.closest("[style]")?.getAttribute("style");
    if (style && length) {
      out.push(Decoration.mark({ class: "shiki", attributes: { style } }).range(at, at + length));
    }
    at += length;
  }
  return out;
}

const HIGHLIGHT_AFTER_MS = 250;

class CodeColors {
  decorations: DecorationSet = Decoration.none;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private gone = false;

  constructor(view: EditorView) {
    this.paint(view);
  }

  update(update: ViewUpdate) {
    if (update.docChanged) this.decorations = this.decorations.map(update.changes);
    if (update.docChanged || refreshed(update)) this.paint(update.view);
  }

  destroy() {
    this.gone = true;
    clearTimeout(this.timer);
  }

  private paint(view: EditorView) {
    clearTimeout(this.timer);
    const blocks = codeBlocks(view.state.doc);
    const html = blocks.map((block) => peekHighlight(block.code, block.lang));
    if (html.includes(undefined)) {
      this.timer = setTimeout(async () => {
        await Promise.all(blocks.map((block) => highlight(block.code, block.lang)));
        if (!this.gone) view.dispatch({ effects: refresh.of(null) });
      }, HIGHLIGHT_AFTER_MS);
      return;
    }
    this.decorations = Decoration.set(
      blocks.flatMap((block, i) => {
        const source = html[i];
        return source ? paintCode(block, source) : [];
      }),
      true,
    );
  }
}

function refreshed(update: ViewUpdate): boolean {
  return update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refresh)));
}

const codeColors = ViewPlugin.fromClass(CodeColors, { decorations: (colors) => colors.decorations });

const hiddenPrefixes = EditorView.atomicRanges.of((view) =>
  Decoration.set(
    linesOf(view.state.doc).flatMap((line) =>
      line.prefix ? [hidden.range(line.from, line.from + line.prefix)] : [],
    ),
  ),
);

const caretAfterPrefix = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged && !tr.selection) return tr;
  const { main } = tr.newSelection;
  if (!main.empty) return tr;
  const { content } = contentStart(tr.newDoc, main.head);
  return main.head < content ? [tr, { selection: { anchor: content }, sequential: true }] : tr;
});

function leaveLineLeft(view: EditorView): boolean {
  const { main } = view.state.selection;
  if (!main.empty) return false;
  const { from, content } = contentStart(view.state.doc, main.head);
  if (content === from || main.head !== content || from === 0) return false;
  view.dispatch({ selection: { anchor: from - 1 }, scrollIntoView: true, userEvent: "select" });
  return true;
}

const wrapSelection = EditorView.inputHandler.of((view, from, to, typed) => {
  const closer = wrapCloser(typed);
  const { main } = view.state.selection;
  if (!closer || view.composing || from === to) return false;
  if (from !== main.from || to !== main.to) return false;
  view.dispatch({
    changes: [
      { from, insert: typed },
      { from: to, insert: closer },
    ],
    selection: EditorSelection.single(from + typed.length, to + typed.length),
    userEvent: "input.type",
  });
  return true;
});

const keepEmptyCopy = (_: ClipboardEvent, view: EditorView) => view.state.selection.main.empty;

const handlers = EditorView.domEventHandlers({
  copy: keepEmptyCopy,
  cut: keepEmptyCopy,
  dragover: (e) => !!e.dataTransfer?.types.includes("Files"),
  drop: (e) => !!e.dataTransfer?.files.length,
});

const theme = EditorView.theme({
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "inherit", lineHeight: "inherit", overflowX: "hidden" },
  ".cm-content": {
    padding: "6px 4px",
    caretColor: "var(--color-fg)",
    userSelect: "text",
    WebkitUserSelect: "text",
    cursor: "text",
  },
  ".cm-line": { padding: "0" },
  ".rc-md-marker, .rc-md-bullet": { color: "var(--color-fg-muted)", opacity: "0.75" },
  ".rc-md-h": { fontWeight: "600", lineHeight: "1.3", paddingBottom: "0.2rem" },
  ".rc-md-below": { paddingTop: "0.65rem" },
  ".rc-md-h1": { fontSize: "1.25rem" },
  ".rc-md-h2": { fontSize: "1.125rem" },
  ".rc-md-h3": { fontSize: "1rem" },
  ".rc-md-h4, .rc-md-h5, .rc-md-h6": { fontSize: "0.875rem" },
  ".rc-md-h6": { color: "var(--color-fg-muted)" },
  ".rc-md-item": {
    paddingLeft: "calc(var(--rc-md-depth) * 1.25rem + var(--rc-md-gutter))",
    paddingBottom: "0.125rem",
  },
  ".rc-md-bullet": {
    display: "inline-block",
    boxSizing: "border-box",
    width: "var(--rc-md-gutter)",
    marginLeft: "calc(-1 * var(--rc-md-gutter))",
    paddingRight: "0.4rem",
    textAlign: "right",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "pre",
    userSelect: "none",
    WebkitUserSelect: "none",
  },
  ".rc-md-bullet:has(.rc-md-task)": { opacity: "1", textAlign: "left", paddingRight: "0" },
  ".rc-md-task": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "0.875rem",
    height: "0.875rem",
    border: "1px solid var(--color-border-strong)",
    borderRadius: "0.25rem",
    verticalAlign: "middle",
    marginTop: "-0.15em",
    overflow: "hidden",
    fontSize: "0.625rem",
    lineHeight: "1",
    color: "var(--color-fg)",
    cursor: "pointer",
  },
  ".rc-md-task[aria-checked=true]": {
    background: "var(--color-fill-strong)",
  },
  ".rc-md-quote": {
    borderLeft: "2px solid color-mix(in srgb, currentcolor 35%, transparent)",
    paddingLeft: "calc(var(--rc-md-depth) * 0.8rem)",
  },
  ".rc-md-strong": { fontWeight: "600" },
  ".rc-md-emphasis": { fontStyle: "italic" },
  ".rc-md-strike": { textDecoration: "line-through" },
  ".rc-md-code": { fontFamily: "var(--font-mono)" },
  ".rc-md-rule": {
    display: "inline-block",
    width: "100%",
    verticalAlign: "middle",
    borderTop: "1px solid var(--color-border-strong)",
  },
  ".rc-md-token": {
    padding: "0.12em 0.38em",
    marginInline: "0.04em",
    borderRadius: "var(--radius-chip)",
    background: "var(--color-fill-strong)",
    boxDecorationBreak: "clone",
    WebkitBoxDecorationBreak: "clone",
  },
  ".rc-md-pill": {
    padding: "0.1em 0.38em",
    marginInline: "0.06em",
  },
  ".rc-md-url": {
    color: "var(--color-accent)",
    background: "color-mix(in srgb, var(--color-accent) 15%, transparent)",
  },
  ".rc-md-code.cm-line": {
    padding: "0 0.75rem",
    background: "color-mix(in srgb, var(--color-fg-muted) 10%, transparent)",
    fontSize: "0.92em",
  },
  ".rc-md-code-first.cm-line": {
    paddingTop: "0.35rem",
    borderRadius: "var(--radius-lg) var(--radius-lg) 0 0",
  },
  ".rc-md-code-last.cm-line": {
    paddingBottom: "0.35rem",
    borderRadius: "0 0 var(--radius-lg) var(--radius-lg)",
  },
  ".rc-md-code-first.rc-md-code-last.cm-line": { borderRadius: "var(--radius-lg)" },
  ".rc-md-fence-shut.cm-line": { height: "0.6rem", lineHeight: "0.6rem", fontSize: "0.5rem", padding: "0" },
  ".rc-md-lang": {
    color: "var(--color-fg-muted)",
    fontFamily: "var(--font-sans)",
    fontSize: "0.75rem",
    userSelect: "none",
    WebkitUserSelect: "none",
  },
  "span.rc-md-code": {
    padding: "0.05em 0.25em",
    borderRadius: "0.3em",
    background: "color-mix(in srgb, var(--color-fg-muted) 12%, transparent)",
    fontSize: "0.92em",
    boxDecorationBreak: "clone",
    WebkitBoxDecorationBreak: "clone",
  },
});

function normalized(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function syncTo(view: EditorView, value: string) {
  const next = normalized(value);
  const now = view.state.doc.toString();
  if (next === now) return;
  const short = Math.min(now.length, next.length);
  let start = 0;
  while (start < short && now[start] === next[start]) start++;
  let tail = 0;
  while (tail < short - start && now[now.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  const changes = view.state.changes({
    from: start,
    to: now.length - tail,
    insert: next.slice(start, next.length - tail),
  });
  const { main } = view.state.selection;
  const replaced = start === 0 && tail === 0;
  view.dispatch({
    changes,
    selection: replaced
      ? { anchor: next.length }
      : { anchor: changes.mapPos(main.anchor, 1), head: changes.mapPos(main.head, 1) },
    annotations: external.of(true),
    scrollIntoView: true,
  });
}

function asField(view: EditorView): ComposerFieldElement {
  const dom = view.contentDOM;
  const nativeFocus = dom.focus.bind(dom);
  const clamp = (offset: number) => Math.max(0, Math.min(offset, view.state.doc.length));
  let focusing = false;
  return Object.defineProperties(dom, {
    value: { get: () => view.state.doc.toString(), set: (value: string) => syncTo(view, value) },
    selectionStart: { get: () => view.state.selection.main.from },
    selectionEnd: { get: () => view.state.selection.main.to },
    setSelectionRange: {
      value: (start: number, end: number) =>
        view.dispatch({ selection: { anchor: clamp(start), head: clamp(end) }, scrollIntoView: true }),
    },
    applyEdits: {
      value: (edits: readonly FieldEdit[], caret?: number) => {
        if (!edits.length) return;
        view.dispatch({
          changes: [...edits],
          selection: caret === undefined ? undefined : { anchor: caret },
          scrollIntoView: true,
          userEvent: "input",
        });
      },
    },
    focus: {
      value: (options?: FocusOptions) => {
        if (focusing) return nativeFocus(options);
        focusing = true;
        try {
          const selection = dom.ownerDocument.getSelection();
          if (!view.state.doc.length && selection?.isCollapsed && selection.anchorNode === dom) {
            const { node, offset } = view.domAtPos(0);
            selection.collapse(node, offset);
          }
          view.focus();
        } finally {
          focusing = false;
        }
      },
    },
  }) as ComposerFieldElement;
}

/** The message field with its Markdown drawn as it reads. What it holds is always the source, character for character. */
export function RichField(props: RichFieldProps) {
  const { field, draftKey, value, mentions, readOnly, placeholder, describedBy, minHeight, maxHeight } =
    props;
  const latest = useRef(props);
  latest.current = props;
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const shown = useRef(draftKey);

  const start = useRef((doc: string) => {
    const hasCollapsible = (doc: Text) => {
      const lines = linesOf(doc);
      return lines.some(
        (line) =>
          line.kind === "fenceOpen" ||
          line.kind === "fenceClose" ||
          line.kind === "rule" ||
          inlineSpans(line.text.slice(line.prefix)).length > 0,
      );
    };
    const painter = ViewPlugin.define(
      (view) => ({
        decorations: decorate(view, latest.current.mentions),
        interactive: hasCollapsible(view.state.doc),
        update(update: ViewUpdate) {
          if (update.docChanged || refreshed(update)) {
            this.interactive = hasCollapsible(update.state.doc);
            this.decorations = decorate(update.view, latest.current.mentions);
          } else if (update.focusChanged || (update.selectionSet && this.interactive)) {
            this.decorations = decorate(update.view, latest.current.mentions);
          }
        },
      }),
      { decorations: (plugin) => plugin.decorations },
    );
    const markerEdge =
      (forward: boolean, extend = false) =>
      (view: EditorView) => {
        const { main } = view.state.selection;
        const boundary = view.moveToLineBoundary(main, forward).head;
        let head = boundary;
        view.plugin(painter)?.decorations.between(boundary, boundary, (from, to, decoration) => {
          if (decoration === hiddenMarker) head = forward ? to : from;
        });
        if (head === boundary) return false;
        view.dispatch({
          selection: EditorSelection.single(extend ? main.anchor : head, head),
          scrollIntoView: true,
          userEvent: "select",
        });
        return true;
      };
    const text = normalized(doc);
    return EditorState.create({
      doc: text,
      selection: { anchor: text.length },
      extensions: [
        theme,
        history(),
        EditorView.lineWrapping,
        keymap.of([
          { key: "Home", run: markerEdge(false), shift: markerEdge(false, true) },
          { key: "End", run: markerEdge(true), shift: markerEdge(true, true) },
          { mac: "Cmd-ArrowLeft", run: markerEdge(false), shift: markerEdge(false, true) },
          { mac: "Cmd-ArrowRight", run: markerEdge(true), shift: markerEdge(true, true) },
          { key: "ArrowLeft", run: leaveLineLeft },
          { key: "Enter", run: () => true, shift: insertNewline },
          { key: "Alt-Enter", run: insertNewline },
          ...historyKeymap.filter((binding) => binding.key !== "Mod-u"),
          ...standardKeymap,
        ]),
        EditorState.changeFilter.of((tr) => !latest.current.readOnly || !!tr.annotation(external)),
        EditorView.scrollMargins.of(() => ({ top: FIELD_FADE, bottom: FIELD_FADE })),
        EditorView.contentAttributes.of(() => {
          const { placeholder, describedBy, readOnly } = latest.current;
          return {
            "aria-label": "Message",
            "aria-readonly": String(readOnly),
            "data-focus-default": "",
            "data-no-ring": "",
            "data-rc-field": "",
            ...(placeholder ? { "aria-placeholder": placeholder } : {}),
            ...(describedBy ? { "aria-describedby": describedBy } : {}),
          };
        }),
        hiddenPrefixes,
        caretAfterPrefix,
        wrapSelection,
        handlers,
        painter,
        codeColors,
        EditorView.updateListener.of((update) => {
          const { onChange, onSelect, onLayout, value } = latest.current;
          if (update.geometryChanged) onLayout();
          if (update.transactions.some((tr) => tr.annotation(external))) return;
          const { from, to } = update.state.selection.main;
          if (update.docChanged) {
            if (!onChange(update.state.doc.toString(), from, to)) syncTo(update.view, value);
          } else if (update.selectionSet || (update.focusChanged && update.view.hasFocus)) {
            onSelect(from, to);
          }
        }),
      ],
    });
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: the editor is made once
  useLayoutEffect(() => {
    const { value } = latest.current;
    const resume = latest.current.resume.current;
    const view = new EditorView({ state: start.current(value), parent: host.current! });
    view.scrollDOM.style.maxHeight = `${maxHeight}px`;
    view.contentDOM.style.minHeight = `${minHeight}px`;
    editor.current = view;
    const element = asField(view);
    field.current = element;
    if (resume) {
      element.setSelectionRange(resume.start, resume.end);
      element.focus();
    }
    return () => {
      if (field.current === element) field.current = null;
      editor.current = null;
      view.destroy();
    };
  }, []);

  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    if (shown.current !== draftKey) {
      shown.current = draftKey;
      view.setState(start.current(value));
    } else {
      syncTo(view, value);
    }
  }, [draftKey, value]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: what the editor reads from its latest props
  useLayoutEffect(() => {
    editor.current?.dispatch({ effects: refresh.of(null), annotations: external.of(true) });
  }, [mentions, readOnly, placeholder, describedBy]);

  return (
    <>
      <div ref={host} />
      {!value && placeholder && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 line-clamp-2 py-1.5 pr-1 pl-2 text-fg-muted"
        >
          <ComposerHint text={placeholder} />
        </div>
      )}
    </>
  );
}
