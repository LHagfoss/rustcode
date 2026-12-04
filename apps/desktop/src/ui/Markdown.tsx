// Reply Markdown, styled after MarkdownText.swift: body text, bold headings,
// mono inline code on a quiet rounded fill, code blocks on the `code-bg` surface
// with a Copy button and Xcode colours, tables and quotes on rounded-xs fills.

import {
  type ComponentProps,
  memo,
  type ReactElement,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import ReactMarkdown, { type Components, defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { hasLongLine } from "../lib/codeWrap";
import { copiesOnClick } from "../lib/copyOnClick";
import { type FileRef, parseInlineRef, parseLinkRef, resolveRef } from "../lib/fileRefs";
import { highlight, peekHighlight } from "../lib/highlight";
import { githubRefOf } from "../lib/links";
import { markdownBlocks } from "../lib/markdownBlocks";
import { remarkMathAsCode, remarkMoneySafeMath } from "../lib/markdownMath";
import { numericColumns, readTable, toCsv, toMarkdown } from "../lib/markdownTable";
import { openExternal, openInEditor } from "../lib/native";
import { advance, newRevealState, type RevealState, rehypeReveal } from "../lib/reveal";
import { hasShell } from "../lib/shell";
import { selectThread, toast, useApp } from "../state/store";
import { Check, Copy, MessagesSquare, TextWrap } from "./icons";
import { LinkChip } from "./LinkChip";
import { MarkdownImage, MermaidBlock } from "./MarkdownMedia";
import { copyText, cx, Pill, Tooltip } from "./primitives";

export function CopyButton({
  text,
  label = "Copy",
  iconOnly,
  size = "sm",
}: {
  text: string;
  label?: string;
  iconOnly?: boolean;
  size?: "sm" | "md";
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  // The label it says, on the button and for a screen reader: "Copied" for a moment.
  const said = copied ? "Copied" : label;
  const copy = () => void copyText(text).then(() => setCopied(true));
  const iconSize = iconOnly && size === "md" ? 14 : 12;
  const icon = (
    <span key={copied ? "copied" : "copy"} className="rc-icon-pop">
      {copied ? <Check size={iconSize} className="text-success" /> : <Copy size={iconSize} />}
    </span>
  );
  if (iconOnly)
    return (
      <Tooltip label={label}>
        <button
          type="button"
          aria-label={said}
          onClick={copy}
          className={cx(
            "inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-fill hover:text-fg",
            size === "md" ? "size-7" : "size-[22px]",
          )}
        >
          {icon}
        </button>
      </Tooltip>
    );
  return (
    <Pill quiet size="sm" aria-label={said} onClick={copy}>
      {icon}
      {said}
    </Pill>
  );
}

export function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  // Highlighted before (the row remounted, or the same snippet): show it in the first frame.
  const [html, setHtml] = useState<string | null>(() => peekHighlight(code, lang) ?? null);
  const highlighted = useRef(html !== null);
  useEffect(() => {
    const cached = peekHighlight(code, lang);
    if (cached !== undefined) {
      highlighted.current = cached !== null;
      setHtml(cached);
      return;
    }
    let live = true;
    // Streaming code re-highlights at most a few times a second.
    const t = setTimeout(
      () => {
        void highlight(code, lang).then(
          (out) => {
            if (!live) return;
            highlighted.current = out !== null;
            setHtml(out);
          },
          () => undefined,
        );
      },
      highlighted.current ? 150 : 0,
    );
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [code, lang]);
  const canWrap = useMemo(() => hasLongLine(code), [code]);
  const [wrapped, setWrapped] = useState(false);
  const wrap = canWrap && wrapped;
  return (
    // The code surface is `code-bg`, the same one diffs, terminals and diagrams use, so a
    // fenced block reads as code rather than as a lighter card in the prose.
    <div className="overflow-hidden rounded-block bg-code-bg">
      <div className="flex items-center justify-between pt-1.5 pr-1.5 pl-4">
        <span className="font-mono text-caption text-fg-muted">{lang || "code"}</span>
        <span className="flex items-center gap-0.5">
          {canWrap && (
            <Pill
              quiet={!wrapped}
              size="sm"
              aria-label="Wrap long lines"
              aria-pressed={wrapped}
              onClick={() => setWrapped(!wrapped)}
            >
              <TextWrap size={12} />
              Wrap
            </Pill>
          )}
          <CopyButton text={code} />
        </span>
      </div>
      {html ? (
        <div
          data-wrap={wrap || undefined}
          className={cx(
            "selectable overflow-x-auto px-4 pt-1 pb-3 font-mono text-callout leading-[20px] [&_pre]:m-0",
            wrap && "[&_pre]:whitespace-pre-wrap [&_pre]:break-words",
          )}
          // Shiki escapes the code; the HTML holds only spans with colour variables.
          // biome-ignore lint/security/noDangerouslySetInnerHtml: highlighted, escaped output
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre
          data-wrap={wrap || undefined}
          className={cx(
            "selectable m-0 overflow-x-auto px-4 pt-1 pb-3 font-mono text-callout leading-[20px]",
            wrap && "whitespace-pre-wrap break-words",
          )}
        >
          {code}
        </pre>
      )}
    </div>
  );
}

/**
 * A reply's table: columns of figures align right in tabular digits, and on hover
 * two small buttons copy it back as Markdown or as CSV for a spreadsheet. The
 * columns are read from the rendered cells after each render, so a table still
 * streaming in re-aligns as rows arrive.
 */
function MarkdownTable({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLTableElement>(null);
  const [copied, setCopied] = useState<"md" | "csv" | null>(null);
  useLayoutEffect(() => {
    const table = ref.current;
    if (!table) return;
    const numeric = numericColumns(readTable(table));
    for (const row of Array.from(table.rows))
      Array.from(row.cells).forEach((cell, i) => {
        cell.classList.toggle("text-right", numeric[i] === true);
        cell.classList.toggle("tabular-nums", numeric[i] === true);
      });
  });
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = (kind: "md" | "csv") => {
    const table = ref.current;
    if (!table) return;
    const plain = readTable(table);
    void copyText(kind === "csv" ? toCsv(plain) : toMarkdown(plain)).then(() => setCopied(kind));
  };
  const button = (kind: "md" | "csv", label: string) => (
    <button
      type="button"
      aria-label={copied === kind ? "Copied" : `Copy as ${label}`}
      onClick={() => copy(kind)}
      className="inline-flex h-[22px] items-center gap-1 rounded-md px-1.5 text-caption text-fg-muted hover:bg-fill hover:text-fg"
    >
      {copied === kind ? <Check size={12} className="text-success" /> : <Copy size={12} />}
      {label}
    </button>
  );
  return (
    <div className="group/table relative">
      <div className="overflow-x-auto rounded-block bg-fill-subtle py-1.5">
        <table ref={ref} className="w-full border-collapse text-left">
          {children}
        </table>
      </div>
      <div className="absolute top-1 right-1 flex gap-0.5 rounded-md bg-surface opacity-0 shadow-1 transition-opacity duration-100 group-hover/table:opacity-100 focus-within:opacity-100">
        {button("md", "Markdown")}
        {button("csv", "CSV")}
      </div>
    </div>
  );
}

/** Opens a file a reply names, resolved against the open thread's folder. */
function openRef(ref: FileRef) {
  const s = useApp.getState();
  const cwd = (s.selectedId ? s.threads[s.selectedId]?.cwd : undefined) ?? s.projectCwd;
  if (!hasShell()) {
    toast("Opening files needs the desktop app.", "info");
    return;
  }
  openInEditor(resolveRef(ref, cwd), ref.line, ref.column).catch((e) =>
    toast(e instanceof Error ? e.message : String(e), "error"),
  );
}

function shortUrl(href: string, children: ReactNode): ReactNode {
  if (typeof children !== "string" || children !== href) return children;
  try {
    const url = new URL(href);
    return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return children;
  }
}

/** Starts the inline code that stands for a sent message's leading command: drawn as a chip. */
export const COMMAND_MARK = "\u2063";

// ---------------------------------------------------------------- math

let katex: Promise<typeof import("katex")> | undefined;

/**
 * KaTeX and its stylesheet, the first time a reply holds math: neither is in the app's
 * startup bundle, and a thread without formulas never downloads them.
 */
function loadKatex(): Promise<typeof import("katex")> {
  katex ??= (async () => {
    const [mod] = await Promise.all([import("katex"), import("katex/dist/katex.min.css")]);
    return mod;
  })();
  return katex;
}

/** A formula: TeX until KaTeX arrives (or forever, if it cannot parse it). */
const Formula = memo(function Formula({ tex, display }: { tex: string; display: boolean }) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void loadKatex().then(
      (k) => {
        if (!live) return;
        try {
          setHtml(
            k.default.renderToString(tex, { displayMode: display, throwOnError: false, strict: false }),
          );
        } catch {
          setHtml(null);
        }
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [tex, display]);
  if (html)
    return (
      <span
        // KaTeX escapes what it writes; the HTML holds only its own spans and MathML.
        // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by KaTeX from escaped input
        dangerouslySetInnerHTML={{ __html: html }}
        className={display ? "block overflow-x-auto py-0.5" : "inline-block align-middle"}
      />
    );
  return (
    <code
      className={cx(
        "rounded-sm bg-fill px-[0.35em] py-[0.1em] font-mono text-[0.85em] [box-decoration-break:clone]",
        display && "block overflow-x-auto whitespace-pre",
      )}
    >
      {tex}
    </code>
  );
});

// Code and file references are inline code (`rounded-inline`), thread mentions a chip; they share
// the padding, in em units so it scales with the text around them.
const INLINE_PAD = "px-[0.4em] py-[0.15em]";
const PILL = `rounded-inline ${INLINE_PAD}`;

/** A thread a message points at, as the composer writes it: `#[Title](rustcode://thread/<id>)`. */
const THREAD_LINK = /^rustcode:\/\/thread\/([^/?#\s]+)$/;

/**
 * The chip a thread mention reads as in a sent message, and the way back to that thread: the name
 * says which thread it is, the press opens it. The title is read from the app, so a thread renamed
 * since the message was sent reads current; a thread that is gone keeps the name it was sent with.
 */
function ThreadChip({ id, label }: { id: string; label?: string }) {
  const title = useApp((s) => s.sessions.find((session) => session.id === id)?.title) ?? label ?? "A thread";
  return (
    <Tooltip label={`Open “${title}”`}>
      <button
        type="button"
        onClick={() => selectThread(id)}
        className={cx(
          "rounded-chip",
          INLINE_PAD,
          "inline-flex max-w-full cursor-pointer items-center gap-1 bg-fill-strong align-baseline text-fg hover:bg-accent/12",
        )}
      >
        <MessagesSquare size={12} className="shrink-0 text-fg-muted" />
        <span className="truncate">{title}</span>
      </button>
    </Tooltip>
  );
}

const components: Components = {
  // A heading takes more air above it than the blocks' own gap gives it, so it groups with
  // the text it heads rather than floating between two paragraphs.
  h1: ({ children }) => (
    <h1 className="mt-5 font-semibold text-[26px] text-fg leading-[1.2] tracking-[-0.01em]">{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-4 font-semibold text-[21px] text-fg leading-[1.25] tracking-[-0.005em]">{children}</h2>
  ),
  h3: ({ children }) => <h3 className="mt-3 font-semibold text-title2 text-fg leading-[1.3]">{children}</h3>,
  h4: ({ children }) => <h4 className="mt-2 font-semibold text-title3 text-fg leading-[1.3]">{children}</h4>,
  p: ({ children }) => <p className="leading-[1.625]">{children}</p>,
  // 600, not the browser's 700: the app's heaviest weight is the semibold of titles.
  strong: ({ children }) => <strong className="font-semibold text-fg">{children}</strong>,
  // A nested list steps its marker (disc, circle, square) instead of only indenting.
  ul: ({ children }) => (
    <ul className="ml-[1.1em] list-disc space-y-1 marker:text-accent [&_ul]:list-[circle] [&_ul_ul]:list-[square]">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="ml-[1.4em] list-decimal space-y-1 tabular marker:font-medium marker:text-accent [&_ol]:list-[lower-alpha] [&_ol_ol]:list-[lower-roman]">
      {children}
    </ol>
  ),
  li: ({ children, className }) => {
    // A task item's box is its marker: no disc beside it, and the box takes the marker's place
    // in the gutter so its text lines up with the text of the items around it.
    const task = typeof className === "string" && className.includes("task-list-item");
    return (
      <li
        className={cx(
          "pl-0.5 leading-[1.625] [&>ol]:mt-0.5 [&>ul]:mt-0.5",
          task &&
            "list-none [&>input]:-ml-[1.1em] [&>input]:mr-1.5 [&>input]:align-middle [&>input]:accent-accent",
        )}
      >
        {children}
      </li>
    );
  },
  a: ({ href, children }) => {
    // A thread the message points at (`state/compose.ts` `mentionText`) opens that thread.
    const thread = href ? THREAD_LINK.exec(href) : null;
    if (thread?.[1])
      return <ThreadChip id={thread[1]} label={typeof children === "string" ? children : undefined} />;
    // GitHub references use their chip even when Markdown gives the link a label.
    return href && (githubRefOf(href) || (/^https?:\/\//i.test(href) && children === href)) ? (
      <LinkChip url={href} />
    ) : (
      <a
        href={href}
        // A press-and-drag over a link picks the words up; without this the engine starts a
        // link drag instead, and the words in the reply cannot be selected through it.
        draggable={false}
        onClick={(e) => {
          e.preventDefault();
          if (!href) return;
          // A relative link names a file in the thread's folder, not a page.
          const ref = parseLinkRef(href);
          if (ref) openRef(ref);
          else openExternal(href);
        }}
        className={cx(
          "rounded-sm px-[0.15em] py-[0.25em] [box-decoration-break:clone]",
          "cursor-pointer text-accent underline decoration-accent/60 underline-offset-[3px] hover:bg-accent/12 hover:decoration-current",
        )}
      >
        {href ? shortUrl(href, children) : children}
      </a>
    );
  },
  blockquote: ({ children }) => (
    <blockquote className="relative rounded-md bg-fill-subtle py-2 pr-3 pl-[21px] text-fg/85 before:absolute before:top-2 before:bottom-2 before:left-2 before:w-[3px] before:rounded-full before:bg-accent/70">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-1 border-border" />,
  img: ({ src, alt }) => <MarkdownImage src={typeof src === "string" ? src : undefined} alt={alt} />,
  table: ({ children }) => <MarkdownTable>{children}</MarkdownTable>,
  // Rows inside the table's card are parted by a hairline, the way a card's rows are.
  tr: ({ children }) => <tr className="border-b border-border/60 last:border-0">{children}</tr>,
  th: ({ children }) => (
    <th className="border-b border-border-strong px-2 py-1.5 font-semibold text-fg">{children}</th>
  ),
  td: ({ children }) => <td className="px-2 py-1.5 align-top text-pretty">{children}</td>,
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children, node }: ComponentProps<"code"> & { node?: { position?: unknown } }) => {
    const text = String(children ?? "");
    const lang = /language-([\w+#.-]+)/.exec(className ?? "")?.[1];
    // A fenced block has a language class or spans lines; inline code has neither.
    const block = lang !== undefined || text.includes("\n");
    void node;
    // remark-math's formulas, as `remarkMathAsCode` hands them over.
    if (lang === "math" || lang === "inline-math")
      return <Formula tex={text.replace(/\n$/, "")} display={lang === "math"} />;
    if (block && lang === "mermaid") {
      const source = text.replace(/\n$/, "");
      return <MermaidBlock code={source} fallback={<CodeBlock code={source} lang={lang} />} />;
    }
    if (block) return <CodeBlock code={text.replace(/\n$/, "")} lang={lang} />;
    if (text.startsWith(COMMAND_MARK))
      return (
        // A sent message's leading slash command: roomier than body `code`, since it heads the
        // message rather than sitting inside a sentence.
        <span className="mr-1 inline-flex h-[21px] items-center rounded-full bg-accent/12 px-2 font-medium font-mono text-caption text-accent leading-[21px]">
          {text.slice(COMMAND_MARK.length)}
        </span>
      );
    const ref = parseInlineRef(text);
    if (ref)
      return (
        // Inline like body `code` and the same size, so a file reference sits in the line the way
        // code does: a <button> is an inline block, and its padding would raise the line around it.
        <Tooltip label={`Open ${ref.path}${ref.line ? ` at line ${ref.line}` : ""}`}>
          <span
            role="link"
            tabIndex={0}
            onClick={() => openRef(ref)}
            onKeyDown={(e) => {
              // A link opens on Enter only: Space scrolls the transcript, as it does past a link.
              if (e.key !== "Enter") return;
              e.preventDefault();
              openRef(ref);
            }}
            className={cx(
              PILL,
              "cursor-pointer bg-accent/10 font-mono text-[0.85em] text-accent outline-none [box-decoration-break:clone] hover:bg-accent/20 keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40",
            )}
          >
            {children}
          </span>
        </Tooltip>
      );
    return (
      // The text is on the clipboard, so the press is the code's own and not what holds it (a
      // link around the words would open as well).
      <Tooltip label="Click to copy">
        <code
          onClick={(e) => {
            // A press that is the end of a drag has just selected the reply: leave it selected.
            if (!copiesOnClick(window.getSelection())) return;
            e.stopPropagation();
            void copyText(e.currentTarget.textContent ?? "");
          }}
          className={cx(
            PILL,
            // `clone` rounds every fragment of code that wraps onto a second line, not only its ends.
            "cursor-pointer bg-code-inline/14 font-mono text-[0.85em] text-code-inline [box-decoration-break:clone] hover:bg-code-inline/20",
          )}
        >
          {children}
        </code>
      </Tooltip>
    );
  },
};

const plugins = [remarkGfm, remarkMoneySafeMath, remarkMathAsCode];

/** react-markdown's safe URLs, plus `file://` and `data:image/` for pictures (MarkdownMedia.tsx checks them). */
export function urlTransform(url: string, key: string): string {
  if (key === "src" && /^(file:\/\/|data:image\/|[a-z]:[\\/])/i.test(url)) return url;
  // A thread mention is the app's own link: it opens a thread, never a page.
  if (THREAD_LINK.test(url)) return url;
  return defaultUrlTransform(url);
}

// Rendered blocks by their source. react-markdown's `Markdown` is a plain
// function (no hooks), so its element tree can be kept: a row scrolled back
// into view, or a finished block above a streaming one, is not parsed again.
const rendered = new Map<string, ReactElement>();
export const RENDERED_MAX = 800;

export function renderBlock(text: string): ReactElement {
  const hit = rendered.get(text);
  if (hit) {
    // Most recently used goes last; the oldest is evicted first.
    rendered.delete(text);
    rendered.set(text, hit);
    return hit;
  }
  const element = ReactMarkdown({ children: text, remarkPlugins: plugins, components, urlTransform });
  rendered.set(text, element);
  if (rendered.size > RENDERED_MAX) rendered.delete(rendered.keys().next().value as string);
  return element;
}

/**
 * Where the reveal keeps each streaming block's word birth times, by reply and
 * block, outside the component: a row the virtualizer drops and brings back,
 * or a thread switched away and back, picks up where it was instead of fading
 * its visible text in again. Entries go when the reply stops streaming, and an
 * LRU cap bounds abandoned streams.
 */
const revealStates = new Map<string, RevealState>();
export const REVEAL_STATES_MAX = 64;

export function forgetReveal(key: string) {
  for (const k of revealStates.keys()) if (k.startsWith(`${key}\u0000`)) revealStates.delete(k);
}

/** Count of cached streaming reveal states, exposed for memory-bound tests. */
export function revealStateCount(): number {
  return revealStates.size;
}

/** The block being written, with the words still fading wrapped in spans (lib/reveal.ts). */
export function renderLive(text: string, stateKey: string): ReactElement {
  const previous = revealStates.get(stateKey);
  const state = advance(previous ?? newRevealState(), text);
  if (previous !== undefined) revealStates.delete(stateKey);
  revealStates.set(stateKey, state);
  if (revealStates.size > REVEAL_STATES_MAX) {
    revealStates.delete(revealStates.keys().next().value as string);
  }
  return ReactMarkdown({
    children: text,
    remarkPlugins: plugins,
    rehypePlugins: [[rehypeReveal, { state, now: performance.now() }]],
    components,
    urlTransform,
  });
}

/**
 * One block of a reply. Every block, the one being written included, is this
 * component, so when the tail finishes (or the reply ends) React keeps its
 * elements: a code block keeps its highlighting, a diagram is not drawn again,
 * and a selection inside it survives.
 */
const Block = memo(function Block({ text, live }: { text: string; live?: string }) {
  return live ? renderLive(text, live) : renderBlock(text);
});

/** The birth each word span's animation was last pinned to: `getAnimations` flushes style, so a span is only asked again when React reused it for a later word. */
const pinnedBirths = new WeakMap<Element, number>();

/**
 * Pins the animation of every word span under `root` whose birth changed since it was last pinned.
 * The animations are read once for the whole reply: asking each span flushed style again after the
 * previous span's `startTime` was set, one style pass per new word in a chunk.
 */
export function pinReveal(root: Element | null) {
  if (!root) return;
  const unpinned = new Map<Element, number>();
  for (const el of root.querySelectorAll<HTMLElement>("[data-birth]")) {
    const birth = Number(el.dataset.birth);
    if (pinnedBirths.get(el) === birth) continue;
    pinnedBirths.set(el, birth);
    unpinned.set(el, birth);
  }
  if (unpinned.size === 0 || !root.getAnimations) return;
  for (const animation of root.getAnimations({ subtree: true })) {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    const birth = target ? unpinned.get(target) : undefined;
    if (birth !== undefined && animation.startTime !== birth) animation.startTime = birth;
  }
}

export const Markdown = memo(function Markdown({
  text,
  className,
  streaming,
  reveal = false,
  revealKey,
}: {
  text: string;
  className?: string;
  /** Growing: parse it block by block, so a chunk re-parses only the last block. */
  streaming?: boolean;
  /** Optional: fade in the words that arrive while it streams (a reply, not a rolling preview). */
  reveal?: boolean;
  /** Which reply this is, so the reveal survives the row remounting; one per component without it. */
  revealKey?: string;
}) {
  // A finished text is one block (one parse, cached by its text); a streaming one is split so the
  // blocks above the one being written keep their elements. Splitting costs a parser per block.
  const blocks = useMemo(() => (streaming ? markdownBlocks(text) : [text]), [text, streaming]);
  const tail = blocks.length - 1;
  const root = useRef<HTMLDivElement>(null);
  const ownKey = useRef<string>(`reveal-${Math.random().toString(36).slice(2)}`);
  const key = revealKey ?? ownKey.current;
  const live = reveal && streaming;
  const tailText = blocks[tail];
  useLayoutEffect(() => {
    if (!live || tailText === undefined) return;
    // Pin each fading word's animation to its birth (lib/reveal.ts): a span React reused for
    // another word, or one that just mounted, then shows that word's point in its fade. Cheaper
    // than restarting: an animation already at its birth is left alone.
    pinReveal(root.current);
    // Only when the tail changed: that is when Block drew new spans. An unrelated re-render keeps
    // the running animations as they are.
  }, [tailText, live]);
  useEffect(() => {
    if (!live) forgetReveal(key);
  }, [live, key]);
  return (
    <div
      ref={root}
      // Replies read at 14px on 24px (`leading-chat`) with 16px between blocks; the app's rows keep
      // the body's 19px (docs/design.md › Type).
      className={cx(
        "selectable flex flex-col gap-4 text-body leading-chat text-fg/95 break-words",
        className,
      )}
    >
      {blocks.map((block, i) => (
        <Block key={i} text={block} live={live && i === tail ? `${key}\u0000${i}` : undefined} />
      ))}
    </div>
  );
});
