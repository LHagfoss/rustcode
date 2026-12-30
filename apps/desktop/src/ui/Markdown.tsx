import "./Markdown.css";
// Reply Markdown, laid out after T3 Code's `ChatMarkdown` (MIT). The prose rules are in `markdown.css`.

import { DropdownMenu } from "radix-ui";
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
import { toast, useApp } from "../state/store";
import { CopyButton } from "./CopyButton";
import { Check, Copy, FileText } from "./icons";
import { TextWrap } from "./iconsExtra";
import { LinkChip } from "./LinkChip";
import { MarkdownImage, MermaidBlock } from "./MarkdownMedia";
import { isAppLink, mentionChip, remarkThreadMentions } from "./MentionChips";
import { copyText, cx, MenuContent, menuItem, Tooltip } from "./primitives";

export { CopyButton };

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
    <div className="overflow-hidden rounded-lg border border-border bg-code-bg">
      <div className="flex items-center justify-between gap-2 border-border border-b bg-fill-subtle/60 px-3 py-1.5 select-none">
        <span className="min-w-0 truncate font-mono text-caption text-fg-muted">{lang || "code"}</span>
        <span className="flex items-center gap-0.5">
          {canWrap && (
            <Tooltip label={wrapped ? "Disable line wrap" : "Wrap lines"}>
              <button
                type="button"
                aria-label="Wrap long lines"
                aria-pressed={wrapped}
                onClick={() => setWrapped(!wrapped)}
                className={cx(
                  "inline-flex size-[22px] items-center justify-center rounded-full hover:bg-fill",
                  wrapped ? "text-accent" : "text-fg-muted hover:text-fg",
                )}
              >
                <TextWrap size={12} />
              </button>
            </Tooltip>
          )}
          <CopyButton text={code} iconOnly />
        </span>
      </div>
      {html ? (
        <div
          data-wrap={wrap || undefined}
          className={cx(
            "selectable overflow-x-auto px-4 py-3 font-mono text-callout leading-[1.55] [&_pre]:m-0",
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
            "selectable m-0 overflow-x-auto px-4 py-3 font-mono text-callout leading-[1.55]",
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
 * A reply's table: columns of figures align right in tabular digits, and the
 * button under it copies it back as Markdown or as CSV for a spreadsheet. The
 * columns are read from the rendered cells after each render, so a table still
 * streaming in re-aligns as rows arrive.
 */
function MarkdownTable({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLTableElement>(null);
  const [copied, setCopied] = useState(false);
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
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = (kind: "md" | "csv") => {
    const table = ref.current;
    if (!table) return;
    const plain = readTable(table);
    void copyText(kind === "csv" ? toCsv(plain) : toMarkdown(plain)).then(() => setCopied(true));
  };
  return (
    <div>
      <div className="overflow-x-auto">
        <table ref={ref}>{children}</table>
      </div>
      <div className="-mx-1 mt-1 flex justify-end select-none">
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              aria-label={copied ? "Copied" : "Copy table"}
              className="inline-flex size-[22px] items-center justify-center rounded-full text-fg-faint hover:bg-fill hover:text-fg"
            >
              {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
            </button>
          </DropdownMenu.Trigger>
          <MenuContent align="end">
            <DropdownMenu.Item className={menuItem} onSelect={() => copy("md")}>
              Copy as Markdown
            </DropdownMenu.Item>
            <DropdownMenu.Item className={menuItem} onSelect={() => copy("csv")}>
              Copy as CSV
            </DropdownMenu.Item>
          </MenuContent>
        </DropdownMenu.Root>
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

const PILL = "rounded-inline px-[0.35em] py-[0.16em]";

type AnchorProps = ComponentProps<"a">;

export function linkTooltip(href?: string, title?: string) {
  return href && title?.trim() ? `${href}\n${title.trim()}` : href;
}

/** A link whose words are the text's own: drawn in the accent, never a chip. */
function TextLink({ href, title, children }: AnchorProps) {
  return (
    <Tooltip label={linkTooltip(href, title)}>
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
        className="rc-md-link cursor-pointer"
      >
        {href ? shortUrl(href, children) : children}
      </a>
    </Tooltip>
  );
}

/**
 * A reply's link: a bare URL and a GitHub reference become a chip, a labelled link is its words.
 */
function linkInReply({ href, title, children }: AnchorProps) {
  // A thread, model or machine the message points at (`state/compose.ts` `mentionText`).
  const chip = href ? mentionChip(href, children) : null;
  if (chip) return chip;
  // GitHub references use their chip even when Markdown gives the link a label.
  return href && (githubRefOf(href) || (/^https?:\/\//i.test(href) && children === href)) ? (
    <LinkChip url={href} />
  ) : (
    <TextLink href={href} title={title}>
      {children}
    </TextLink>
  );
}

/**
 * The user's own message: a link keeps the words they wrote, so the bubble's text is theirs and
 * every link on the line sits on the text's own baseline and padding.
 */
function linkAsText({ href, title, children }: AnchorProps) {
  const chip = href ? mentionChip(href, children) : null;
  return (
    chip ?? (
      <TextLink href={href} title={title}>
        {children}
      </TextLink>
    )
  );
}

const components: Components = {
  a: linkInReply,
  img: ({ src, alt }) => <MarkdownImage src={typeof src === "string" ? src : undefined} alt={alt} />,
  table: ({ children }) => <MarkdownTable>{children}</MarkdownTable>,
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
            className="cursor-pointer rounded-inline text-accent outline-none hover:underline keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/40"
          >
            <FileText size="1em" aria-hidden className="mr-[0.2em] inline align-[-0.125em]" />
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
            "cursor-pointer bg-code-inline/8 font-mono font-normal text-[0.85em] text-code-inline [box-decoration-break:clone] hover:bg-code-inline/14",
          )}
        >
          {children}
        </code>
      </Tooltip>
    );
  },
};

/** What a message the user typed renders its links with (`Markdown`'s `links`). */
const plainComponents: Components = { ...components, a: linkAsText };

type RemarkPlugins = ComponentProps<typeof ReactMarkdown>["remarkPlugins"];

const GFM_SYNTAX = /[|~@]|(?:https?|xmpp):\/\/|www\.|mailto:|\[[ xX^]/i;
const PLUGIN_SETS: Record<number, RemarkPlugins> = {
  0: [],
  1: [remarkGfm],
  2: [remarkMoneySafeMath, remarkMathAsCode],
  3: [remarkGfm, remarkMoneySafeMath, remarkMathAsCode],
  4: [remarkThreadMentions],
  5: [remarkGfm, remarkThreadMentions],
  6: [remarkMoneySafeMath, remarkMathAsCode, remarkThreadMentions],
  7: [remarkGfm, remarkMoneySafeMath, remarkMathAsCode, remarkThreadMentions],
};

function pluginsFor(text: string): RemarkPlugins {
  const mask =
    (GFM_SYNTAX.test(text) ? 1 : 0) |
    (text.includes("$$") ? 2 : 0) |
    (text.includes("rustcode://thread/") ? 4 : 0);
  return PLUGIN_SETS[mask]!;
}

/** react-markdown's safe URLs, plus `file://` and `data:image/` for pictures (MarkdownMedia.tsx checks them). */
export function urlTransform(url: string, key: string): string {
  if (key === "src" && /^(file:\/\/|data:image\/|[a-z]:[\\/])/i.test(url)) return url;
  // A thread mention is the app's own link: it opens a thread, never a page.
  if (isAppLink(url)) return url;
  return defaultUrlTransform(url);
}

// Rendered blocks by their source. react-markdown's `Markdown` is a plain
// function (no hooks), so its element tree can be kept: a row scrolled back
// into view, or a finished block above a streaming one, is not parsed again.
const rendered = new Map<string, ReactElement>();
export const RENDERED_MAX = 800;

export function renderBlock(text: string, links: Links = "chip"): ReactElement {
  const key = links === "plain" ? `plain\u0000${text}` : text;
  const hit = rendered.get(key);
  if (hit) {
    // Most recently used goes last; the oldest is evicted first.
    rendered.delete(key);
    rendered.set(key, hit);
    return hit;
  }
  const element = ReactMarkdown({
    children: text,
    remarkPlugins: pluginsFor(text),
    components: links === "plain" ? plainComponents : components,
    urlTransform,
  });
  rendered.set(key, element);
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
    remarkPlugins: pluginsFor(text),
    rehypePlugins: [[rehypeReveal, { state, now: performance.now() }]],
    components,
    urlTransform,
  });
}

/** Which links a text draws: a reply chips a bare URL, a message the user typed keeps its words. */
export type Links = "chip" | "plain";

/**
 * One block of a reply. Every block, the one being written included, is this
 * component, so when the tail finishes (or the reply ends) React keeps its
 * elements: a code block keeps its highlighting, a diagram is not drawn again,
 * and a selection inside it survives.
 */
const Block = memo(function Block({ text, live, links }: { text: string; live?: string; links: Links }) {
  return live ? renderLive(text, live) : renderBlock(text, links);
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
  const scopes = new Set<Element>();
  const collect = (list: HTMLCollectionOf<Element>) => {
    for (let i = 0; i < list.length; i++) {
      const el = list[i] as HTMLElement;
      const raw = el.dataset.birth;
      if (!raw) continue;
      const birth = Number(raw);
      if (pinnedBirths.get(el) === birth) continue;
      pinnedBirths.set(el, birth);
      unpinned.set(el, birth);
      let top: Element = el;
      while (top.parentElement && top.parentElement !== root) top = top.parentElement;
      scopes.add(top);
    }
  };
  collect(root.getElementsByClassName("rc-reveal"));
  collect(root.getElementsByClassName("rc-reveal-block"));
  if (unpinned.size === 0) return;
  for (const scope of scopes) {
    if (!scope.getAnimations) continue;
    for (const animation of scope.getAnimations({ subtree: true })) {
      const target = (animation.effect as KeyframeEffect | null)?.target;
      const birth = target ? unpinned.get(target) : undefined;
      if (birth !== undefined && animation.startTime !== birth) animation.startTime = birth;
    }
  }
}

export const Markdown = memo(function Markdown({
  text,
  className,
  streaming,
  reveal = false,
  revealKey,
  links = "chip",
}: {
  text: string;
  className?: string;
  /** Growing: parse it block by block, so a chunk re-parses only the last block. */
  streaming?: boolean;
  /** Optional: fade in the words that arrive while it streams (a reply, not a rolling preview). */
  reveal?: boolean;
  /** Which reply this is, so the reveal survives the row remounting; one per component without it. */
  revealKey?: string;
  /** A message the user typed passes `plain`: its links keep the words they wrote. */
  links?: Links;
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
      className={cx("rc-markdown selectable min-w-0 text-reading text-fg wrap-anywhere", className)}
    >
      {blocks.map((block, i) => (
        <Block
          key={i}
          text={block}
          live={live && i === tail ? `${key}\u0000${i}` : undefined}
          links={links}
        />
      ))}
    </div>
  );
});
