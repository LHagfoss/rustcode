import { type RefObject, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { bindingFromEvent, commandFor, formatBinding } from "../lib/keys";
import { quoteFileSelection, quoteMarkdown } from "../lib/quoteSelection";
import { appendToComposer } from "../state/composerInsert";
import { openSideChat, useApp } from "../state/store";
import { MessageSquareQuote } from "./icons";
import { Pill } from "./primitives";

/** Marks the part of a reply whose text can be quoted into the composer. */
export const QUOTE_SOURCE = "data-quote-source";
/** Names the file a diff or code block comes from, so quoting wraps it as a fenced snippet. */
export const QUOTE_FILE = "data-quote-file";

const QUOTE_BINDING = "mod+shift+l";

export function matchesQuoteShortcut(event: KeyboardEvent, overrides: Record<string, string>) {
  return (
    !event.defaultPrevented &&
    !event.repeat &&
    bindingFromEvent(event) === QUOTE_BINDING &&
    !commandFor(overrides, event)
  );
}

function insertQuote(quote: string) {
  appendToComposer(`${quote}\n\n`);
  document.getSelection()?.removeAllRanges();
}

const CHIP_GAP = 8;
const CHIP_HEIGHT = 32;

interface Marked {
  quote: string;
  replyText?: string;
  x: number;
  y: number;
}

function sourceOf(node: Node | null): Element | null {
  const el = node instanceof Element ? node : node?.parentElement;
  return el?.closest(`[${QUOTE_SOURCE}]`) ?? null;
}

/** What is marked inside one reply in `container`, with where the chip goes; null otherwise. */
function readSelection(container: HTMLElement, sideChat = false): Marked | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const source = sourceOf(selection.anchorNode);
  if (!source || source !== sourceOf(selection.focusNode) || !container.contains(source)) return null;
  const filePath = source.getAttribute(QUOTE_FILE);
  const text = selection.toString();
  const halfWidth = sideChat && !filePath ? 128 : 60;
  const quote = filePath ? quoteFileSelection(text, filePath) : quoteMarkdown(text);
  if (!quote) return null;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  const bounds = container.getBoundingClientRect();
  if (rect.bottom < bounds.top || rect.top > bounds.bottom) return null;
  const above = rect.top - CHIP_GAP - CHIP_HEIGHT;
  return {
    quote,
    replyText: filePath ? undefined : text,
    x: Math.min(Math.max(rect.left + rect.width / 2, bounds.left + halfWidth), bounds.right - halfWidth),
    y: above >= bounds.top ? above : Math.min(rect.bottom + CHIP_GAP, bounds.bottom - CHIP_HEIGHT),
  };
}

/**
 * A Quote chip over text marked in a reply: pressing it puts the text in the composer as a block
 * quote, after the draft, so the user can ask about exactly that part. It follows the selection,
 * and goes away when the selection does, on scroll and on Escape.
 */
export function QuoteSelection({
  container,
  threadId,
}: {
  container: RefObject<HTMLElement | null>;
  threadId?: string;
}) {
  const sideChat = useApp((s) => Boolean(threadId && s.agent?.lineage));
  const [marked, setMarked] = useState<Marked | null>(null);
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    let frame = 0;
    const read = (event: Event) => {
      cancelAnimationFrame(frame);
      if (event.target !== document) {
        setMarked(null);
        return;
      }
      frame = requestAnimationFrame(() => setMarked(readSelection(el, sideChat)));
    };
    const hide = () => setMarked(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    document.addEventListener("selectionchange", read);
    el.addEventListener("scroll", hide, { passive: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", hide);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", read);
      el.removeEventListener("scroll", hide);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", hide);
    };
  }, [container, sideChat]);
  useEffect(() => {
    if (!marked) return;
    const onQuote = (event: KeyboardEvent) => {
      if (!matchesQuoteShortcut(event, useApp.getState().shortcuts) || !container.current) return;
      const selection = readSelection(container.current);
      if (!selection) return;
      event.preventDefault();
      insertQuote(selection.quote);
      setMarked(null);
    };
    window.addEventListener("keydown", onQuote);
    return () => window.removeEventListener("keydown", onQuote);
  }, [container, marked]);
  if (!marked) return null;
  const { replyText } = marked;
  return createPortal(
    <div
      data-quote-chip
      className="elevated fixed z-50 -translate-x-1/2 flex items-center rounded-full p-0.5"
      style={{ left: marked.x, top: marked.y }}
    >
      <Pill
        quiet
        size="md"
        aria-label="Quote in the composer"
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => {
          insertQuote(marked.quote);
          setMarked(null);
        }}
      >
        <MessageSquareQuote size={13} />
        <span className="font-medium text-fg">Quote</span>{" "}
        <kbd className="ml-0.5 font-sans text-fg-muted text-sub">{formatBinding(QUOTE_BINDING)}</kbd>
      </Pill>
      {sideChat && threadId && replyText && (
        <Pill
          quiet
          size="md"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => {
            void openSideChat(threadId, replyText, { fromSelection: true });
            document.getSelection()?.removeAllRanges();
            setMarked(null);
          }}
        >
          Ask in side chat
        </Pill>
      )}
    </div>,
    document.body,
  );
}
