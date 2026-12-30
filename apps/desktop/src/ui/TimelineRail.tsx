// The thread's minimap: a strip per message you sent in the gutter left of
// the chat, grouping neighboring turns when the strips would get too close.
// Strips of the turns on screen read brighter. Hovering widens the strips
// around the pointer and shows that turn's message and how it was answered;
// clicking goes there, and the chevrons step a turn at a time. It renders only
// when the turns or the ones on screen change, never per scroll frame.
//
// A turn a rewind can go back to is named in its hover card instead of marked on
// the strip: the card says which checkpoint it is (the head, the newest, the turn
// the thread is at, is current) and offers the rewind the turn's Changes chip
// does, so the strips stay plain marks with no dot on them. The card sits clear
// of the strip rather than widening it, waits a moment before it goes and then
// takes the pointer itself, holding the turn it shows while the pointer is
// inside: moving into it never re-picks a turn, and a click on its body still
// goes to the turn.

import { type MouseEvent, memo, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import type { Checkpoint } from "../acp/v2";
import { clip } from "../lib/clip";
import type { StatusGroup } from "../state/fold";
import { summarizeNotice } from "../state/noticeSummary";
import { noticeLine, type TranscriptItem } from "../state/thread";
import { cachedTurnTitle } from "../state/transcriptModel";
import { recordedWake, wakeNotice } from "../state/wakeNotice";
import { ChevronDown, ChevronUp } from "./icons";
import { History } from "./iconsExtra";
import { cx, MenuSearchField, Pill, Tooltip } from "./primitives";
import { rewindNote } from "./TurnChanges";

export interface Turn {
  /** The user message's row in the transcript. */
  row: number;
  /** That message's id, which its checkpoint is paired with. */
  id: string;
  title: string;
}

export function timelineTurns(
  rows: { item?: TranscriptItem; statusGroup?: StatusGroup }[],
  previous: Turn[],
): Turn[] {
  let index = 0;
  let next: Turn[] | undefined;
  for (let row = 0; row < rows.length; row++) {
    const { item, statusGroup } = rows[row]!;
    if (item?.kind !== "user") continue;
    const title =
      item.wake || item.continued
        ? cachedTurnTitle(
            item,
            (text) => {
              const wake = statusGroup
                ? wakeNotice(statusGroup.items.flatMap((part) => (part.kind === "user" ? [part.text] : [])))
                : recordedWake(item);
              if (!wake) {
                const line = noticeLine(text);
                return /^(?:- )?link_id /.test(line) ? "Delegate update" : turnTitle(summarizeNotice(line));
              }
              return turnTitle(
                noticeLine(!statusGroup && wake.titles ? `${wake.label}: ${wake.titles}` : wake.label),
              );
            },
            statusGroup?.items,
          )
        : cachedTurnTitle(item, turnTitle);
    const old = previous[index];
    if (next || old?.row !== row || old.id !== item.id || old.title !== title) {
      next ??= previous.slice(0, index);
      next.push({ row, id: item.id, title });
    }
    index++;
  }
  return next ?? (index === previous.length ? previous : previous.slice(0, index));
}

/** A turn with a checkpoint, by its index in `turns`: the card names it and offers the rewind. */
export interface RailNode {
  at: number;
  /** The checkpoint a rewind from that turn goes back to. */
  checkpoint: Checkpoint;
}

/** Distance between strip centers in pixels, before and after squeezing to fit. */
const STEP = 8;
const MIN_STEP = 5;

/** A rendered tick on the rail, covering a contiguous range of turns. */
export interface RailTick {
  index: number;
  start: number;
  end: number;
  position: number;
}

/** The rail height spans the centers of the first and last strips. */
export function sampleTicks(count: number, height: number): RailTick[] {
  if (count <= 0) return [];
  if (count === 1) return [{ index: 0, start: 0, end: 0, position: 0 }];
  const slots = Math.floor(height / MIN_STEP) + 1;
  if (slots <= 1) return [{ index: 0, start: 0, end: count - 1, position: 50 }];
  if (count <= slots) {
    return Array.from({ length: count }, (_, index) => ({
      index,
      start: index,
      end: index,
      position: (index / (count - 1)) * 100,
    }));
  }
  const indices = Array.from({ length: slots }, (_, slot) => Math.round((slot / (slots - 1)) * (count - 1)));
  return indices.map((index, slot) => {
    const start = slot === 0 ? 0 : Math.floor((indices[slot - 1]! + index) / 2) + 1;
    const end = slot === slots - 1 ? count - 1 : Math.floor((index + indices[slot + 1]!) / 2);
    return {
      index,
      start,
      end,
      position: (slot / (slots - 1)) * 100,
    };
  });
}

/** The sampled tick slot representing `turnIndex`. */
export function nearestTickSlot(ticks: RailTick[], turnIndex: number): number {
  if (ticks.length === 0) return 0;
  for (let i = 0; i < ticks.length; i++) {
    if (turnIndex >= ticks[i]!.start && turnIndex <= ticks[i]!.end) return i;
  }
  return turnIndex <= ticks[0]!.index ? 0 : ticks.length - 1;
}

/** Kept free above and below the strip for the chevrons. */
const MARGIN = 40;
/** Where the strip starts in the gutter. */
const LEFT = 12;
/** The card's gap from the strip, and how wide it is: it sits clear of the strip's hit area. */
const CARD_GAP = 8;
const CARD_WIDTH = 320;
/** How wide a strip draws (`w-6`), so the card never covers one where the gutter is narrow. */
const STRIP_WIDTH = 24;
/** How long a card that can be pointed at stays while the pointer crosses to it. */
const HOVER_INTENT = 160;
/** From this much gutter the minimap stays visible; with less it shows on hover. */
const PERSISTENT_GUTTER = 48;
/** The chat's column; the gutter is what is left beside it. */
const COLUMN = 768;

/** How wide the gutter leaves the rail's hit area, in px: 0 when there is no room to hover it. */
export function railHitWidth(width: number): number {
  const gutter = (width - COLUMN) / 2;
  return Math.max(0, Math.min(40, Math.floor(gutter) - LEFT));
}

/** The strip's height for this many turns: their natural spacing, or what the view has room for. */
export function railHeight(count: number, visible: number): number {
  return Math.max(1, Math.min((count - 1) * STEP, visible - 2 * MARGIN));
}

/**
 * The card's box, right of the strip's hit area and of the strips it draws (`left` never lands inside
 * either): pointing at the card is pointing at the card, not at a turn, so the turn it shows cannot
 * change under the pointer.
 */
export function cardBox(hit: number): { left: number; width: number } {
  return { left: Math.max(hit, STRIP_WIDTH) + CARD_GAP, width: CARD_WIDTH };
}

/**
 * The card's rewind, when that strip has a checkpoint and the thread can go back: disabled while the
 * thread runs, and saying what the click does, since a checkpointed engine goes back without a confirm.
 */
export function rewindOffer(
  checkpoint: Checkpoint | undefined,
  offered: boolean,
  { busy, keep }: { busy: boolean; keep: boolean },
): { turn: number; disabled: boolean; note: string } | undefined {
  if (!checkpoint || !offered) return undefined;
  return {
    turn: checkpoint.turn,
    disabled: busy,
    note: busy ? "Stop the turn first" : rewindNote(true, keep, checkpoint.turn),
  };
}

/** Which turn a pointer `y` px down the strip is nearest to. */
export function railIndexAt(y: number, height: number, count: number): number {
  if (count <= 1 || height <= 0) return 0;
  const at = Math.round((y / height) * (count - 1));
  return Math.max(0, Math.min(count - 1, at));
}

/** How wide a strip draws, by how far it is from the hovered one. */
export function railScale(distance: number | null): number {
  if (distance === 0) return 1;
  if (distance === 1) return 0.667;
  if (distance === 2) return 0.417;
  return 0.333;
}

/** How the rail's button is named: the turn, plus the checkpoint it carries when it has one. */
export function railLabel(title: string, checkpoint: number | undefined, head: boolean): string {
  const at = checkpoint === undefined ? "" : `, checkpoint turn ${checkpoint}${head ? ", current" : ""}`;
  return `Jump to message: ${title}${at}`;
}

/** The first words of `text`, on one line, cut at a word. */
export function turnTitle(text: string, limit = 120): string {
  let out = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = out ? `${out} ${word}` : word;
    if (next.length > limit) return out ? `${out}…` : `${clip(word, limit)}…`;
    out = next;
  }
  return out || "Message";
}

/** A reply as a preview reads it: its words, without the Markdown around them. */
export function plainPreview(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const turnDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

export function turnDetails(rows: { item?: TranscriptItem }[], row: number) {
  const user = rows[row]?.item;
  let reply: string | undefined;
  let end: Extract<TranscriptItem, { kind: "turnEnd" }> | undefined;
  for (let i = row + 1; i < rows.length; i++) {
    const item = rows[i]?.item;
    if (item?.kind === "user") break;
    if (item?.kind === "assistant") reply = item.text;
    if (item?.kind === "turnEnd") end = item;
  }
  return {
    prompt: user?.kind === "user" && !user.wake && !user.continued ? user.text : "",
    reply: reply && plainPreview(reply),
    at: (user?.kind === "user" ? user.at : undefined) ?? end?.at,
    outcome: end && { completed: "Completed", cancelled: "Stopped", failed: "Failed" }[end.outcome],
  };
}

function RailStep({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip label={label} side="right">
      <button
        type="button"
        tabIndex={-1}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className="flex size-5 rc-icon-button"
      >
        {children}
      </button>
    </Tooltip>
  );
}

export const TimelineRail = memo(function TimelineRail({
  turns,
  current,
  last,
  width,
  visible,
  offset = 0,
  onJump,
  detailsOf,
  scrollRef,
  cancelJump,
  nodes = [],
  onRewind,
  keepsAttempts = false,
  busy = false,
}: {
  turns: Turn[];
  /** Index into `turns`: the turn being read. */
  current: number;
  /** The last turn on screen; `current` to this read brighter. */
  last: number;
  /** The transcript's width and the height of its visible part (above the composer). */
  width: number;
  visible: number;
  /** Where the visible part starts (under a floating header). */
  offset?: number;
  onJump: (row: number) => void;
  detailsOf: (row: number) => ReturnType<typeof turnDetails>;
  scrollRef?: RefObject<HTMLElement | null>;
  cancelJump?: () => void;
  /** The turns that have a checkpoint: the last one is the head, which the card marks current. */
  nodes?: RailNode[];
  /** Rewind to a checkpoint: the card's button, when the thread can go back. */
  onRewind?: (checkpoint: Checkpoint) => void;
  /** The engine keeps the state a rewind abandons, so the attempt can be restored. */
  keepsAttempts?: boolean;
  /** The thread is running, so a rewind waits for it to stop. */
  busy?: boolean;
}) {
  const [active, setActive] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const searchStart = useRef(0);
  const previewed = useRef(false);
  const strip = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The pointer is on the card: the turn it shows holds still and the strip behind it ignores the pointer.
  const inCard = useRef(false);
  // A focus the rail asked for itself (Escape, a rewind) must not put the card back.
  const quietFocus = useRef(false);
  const hit = railHitWidth(width);
  const keepOpen = () => {
    if (closing.current !== null) clearTimeout(closing.current);
    closing.current = null;
  };
  // The card sits a gap right of the strip: a short wait lets the pointer cross it.
  const closeSoon = () => {
    keepOpen();
    if (searching) return;
    closing.current = setTimeout(() => {
      closing.current = null;
      setActive(null);
    }, HOVER_INTENT);
  };
  // Putting focus on the strip without opening the card on the way.
  const focusStrip = () => {
    const element = strip.current;
    if (!element) return;
    quietFocus.current = document.activeElement !== element;
    element.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (active === null || searching || inCard.current) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-outline-index="${active}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [active, searching]);
  // A card that is closing when the rail goes does not come back.
  useEffect(
    () => () => {
      if (closing.current !== null) clearTimeout(closing.current);
    },
    [],
  );
  if (turns.length < 2 || visible <= 0 || hit <= 0) return null;
  const count = turns.length;
  const height = railHeight(count, visible);
  const ticks = sampleTicks(count, height);
  const shown = active !== null && active < count ? active : null;
  const shownSlot = shown === null ? null : nearestTickSlot(ticks, shown);
  const hovered = shown === null ? null : turns[shown]!;
  const nodeAt = (index: number) => nodes.find((node) => node.at === index);
  const head = nodes.at(-1);
  const box = cardBox(hit);
  const popoverWidth = Math.min(box.width, Math.max(240, width - box.left - LEFT - 16));
  const popoverMaxHeight = Math.max(180, Math.min(380, visible - 24));
  const closeOutline = (restore = false) => {
    keepOpen();
    if (restore && previewed.current) {
      cancelJump?.();
      scrollRef?.current?.scrollTo({ top: searchStart.current, behavior: "instant" });
    }
    previewed.current = false;
    inCard.current = false;
    setSearching(false);
    setQuery("");
    setActive(null);
  };
  const filter = query.trim().toLowerCase().replace(/\s+/g, " ");
  const results = hovered
    ? turns.flatMap((turn, index) => {
        const detail = searching || index === shown ? detailsOf(turn.row) : undefined;
        if (
          filter &&
          ![turn.title, detail?.prompt, detail?.reply].some((text) =>
            text?.toLowerCase().replace(/\s+/g, " ").includes(filter),
          )
        )
          return [];
        return [{ turn, index, detail }];
      })
    : [];
  const goRewind = (node: RailNode | undefined) => {
    if (!node || !onRewind) return;
    closeOutline();
    // The button goes with the card, so the focus lands back on the strip, where the keyboard was.
    focusStrip();
    onRewind(node.checkpoint);
  };
  // The turn Enter goes to, so the label says what pressing it does, checkpoint and all.
  const target = shown ?? current;
  const targetTurn = turns[target];
  const targetNode = nodeAt(target);
  const ariaLabel = targetTurn
    ? railLabel(targetTurn.title, targetNode?.checkpoint.turn, head?.at === target)
    : "Jump to message";
  const indexAt = (e: MouseEvent) => {
    const rect = strip.current!.getBoundingClientRect();
    return railIndexAt(e.clientY - rect.top, rect.height, count);
  };
  const step = (delta: number) => {
    const next = turns[current + delta];
    if (next) onJump(next.row);
  };
  return (
    <nav
      aria-label="Thread timeline"
      className={cx(
        "group/rail pointer-events-none absolute left-0 z-10 w-18",
        (width - COLUMN) / 2 < PERSISTENT_GUTTER &&
          "opacity-0 transition-opacity duration-150 focus-within:opacity-100 hover:opacity-100",
      )}
      style={{ top: offset, height: visible }}
    >
      <div
        className="pointer-events-auto absolute -translate-y-1/2"
        style={{ top: "50%", left: LEFT, width: hit, height }}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || shown === null) return;
          e.preventDefault();
          e.stopPropagation();
          closeOutline(true);
          focusStrip();
        }}
        onFocusCapture={keepOpen}
        onBlur={(e) => {
          // Focus moving between the strip, the card and the chevrons keeps the card; leaving ends it.
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          inCard.current = false;
          if (!searching && e.relatedTarget && listRef.current?.contains(e.target)) return closeSoon();
          closeOutline();
        }}
      >
        <span className="-translate-x-1/2 absolute bottom-full left-1 mb-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/rail:opacity-100">
          <RailStep label="Previous turn" disabled={current <= 0} onClick={() => step(-1)}>
            <ChevronUp size={14} />
          </RailStep>
        </span>
        <button
          ref={strip}
          type="button"
          aria-label={ariaLabel}
          aria-description="Use Up and Down to choose a turn, Home or End to go to the first or last, and Enter to jump."
          className="absolute inset-0 cursor-pointer rounded-xs outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-accent/50"
          onMouseMove={(e) => {
            if (searching || inCard.current) return;
            keepOpen();
            setActive(indexAt(e));
          }}
          onMouseLeave={closeSoon}
          onFocus={() => {
            if (quietFocus.current) {
              quietFocus.current = false;
              return;
            }
            setActive((a) => a ?? current);
          }}
          onClick={(e) => {
            const turn = turns[indexAt(e)];
            if (turn) onJump(turn.row);
            closeOutline();
            e.currentTarget.blur();
          }}
          onWheel={(e) => {
            if (searching || e.deltaY === 0) return;
            e.preventDefault();
            e.stopPropagation();
            keepOpen();
            const delta = e.deltaY > 0 ? 1 : -1;
            setActive((a) => Math.max(0, Math.min(count - 1, (a ?? current) + delta)));
          }}
          onKeyDown={(e) => {
            if (searching) return;
            const move = { ArrowDown: 1, ArrowUp: -1 }[e.key];
            if (move) {
              e.preventDefault();
              keepOpen();
              setActive((a) => Math.max(0, Math.min(count - 1, (a ?? current) + move)));
            } else if (e.key === "Home" || e.key === "End") {
              e.preventDefault();
              keepOpen();
              setActive(e.key === "Home" ? 0 : count - 1);
            } else if ((e.key === "Enter" || e.key === " ") && targetTurn) {
              e.preventDefault();
              onJump(targetTurn.row);
            }
          }}
        >
          {ticks.map((tick, slot) => {
            const inView = tick.start <= last && tick.end >= current;
            const isShown = slot === shownSlot;
            return (
              <span
                key={tick.index}
                aria-hidden
                data-in-view={inView}
                className={cx(
                  "-translate-y-1/2 pointer-events-none absolute left-0 h-0.5 w-6 origin-left rounded-full transition-[transform,background-color] duration-150",
                  inView ? "bg-fg/60" : isShown ? "bg-fg/50" : "bg-fg/25",
                )}
                style={{
                  top: `${tick.position}%`,
                  transform: `translateY(-50%) scaleX(${railScale(shownSlot === null ? null : Math.abs(slot - shownSlot))})`,
                }}
              />
            );
          })}
        </button>
        {hovered && (
          <div
            role="region"
            aria-label="Thread outline"
            className="elevated pointer-events-auto absolute z-20 flex flex-col overflow-hidden rounded-menu border border-border bg-surface-2 text-left"
            style={{
              left: box.left,
              width: popoverWidth,
              top: "50%",
              transform: "translateY(-50%)",
              maxHeight: popoverMaxHeight,
            }}
            onMouseEnter={() => {
              // Pointing here freezes the turn: the card cannot chase the pointer it is under.
              inCard.current = true;
              keepOpen();
            }}
            onMouseLeave={() => {
              inCard.current = false;
              closeSoon();
            }}
          >
            <div
              className="shrink-0 border-b border-border p-2"
              onFocus={() => {
                if (searching) return;
                searchStart.current = scrollRef?.current?.scrollTop ?? 0;
                setSearching(true);
              }}
            >
              <MenuSearchField
                label="Filter turns"
                placeholder="Filter turns"
                value={query}
                onChange={(value) => {
                  setQuery(value);
                  if (listRef.current) listRef.current.scrollTop = 0;
                }}
              />
            </div>
            <div
              ref={listRef}
              tabIndex={-1}
              className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain scroll-py-2 p-2"
            >
              {results.length === 0 && <p className="px-2 py-2 text-sub text-fg-muted">No matching turns</p>}
              {results.map(({ turn, index, detail }) => {
                const isActive = index === shown;
                const inView = index >= current && index <= last;
                const node = nodeAt(index);
                const isHead = head?.at === index;
                const rowReply = detail?.reply;
                const rowRewind =
                  isActive || searching
                    ? rewindOffer(node?.checkpoint, onRewind !== undefined, {
                        busy,
                        keep: keepsAttempts,
                      })
                    : undefined;
                return (
                  <div key={turn.row} data-outline-index={index} className="flex flex-col">
                    <button
                      type="button"
                      tabIndex={searching ? 0 : -1}
                      aria-current={inView ? "location" : undefined}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => {
                        if (searching) {
                          previewed.current = true;
                          setActive(index);
                        } else {
                          closeOutline();
                        }
                        onJump(turn.row);
                      }}
                      className={cx(
                        "group flex w-full cursor-pointer items-start gap-3 rounded-menu-item px-2 py-2 text-left outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-accent/50",
                        isActive ? "bg-fill text-fg" : "text-fg-muted hover:bg-fill-subtle hover:text-fg",
                      )}
                    >
                      <span
                        className={cx(
                          "w-6 shrink-0 text-right text-caption leading-5 tabular",
                          isActive ? "font-medium text-fg-muted" : "text-fg-faint group-hover:text-fg-muted",
                        )}
                      >
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span
                            className={cx(
                              "min-w-0 flex-1 truncate text-callout leading-5",
                              isActive ? "font-medium text-fg" : "text-fg-muted group-hover:text-fg",
                            )}
                          >
                            {turn.title}
                          </span>
                          {inView && (
                            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-accent" />
                          )}
                        </span>
                        {detail && (detail.at != null || detail.outcome) && (
                          <span className="mt-1 flex flex-wrap items-center gap-x-2 text-caption text-fg-muted">
                            {detail.at != null && (
                              <time dateTime={new Date(detail.at).toISOString()}>
                                {turnDate.format(detail.at)}
                              </time>
                            )}
                            {detail.outcome && <span>{detail.outcome}</span>}
                          </span>
                        )}
                        {node && (
                          <span
                            className={cx(
                              "mt-1 inline-flex items-center gap-1.5 text-caption leading-4 tabular",
                              isActive ? "text-fg-muted" : "text-fg-faint",
                            )}
                          >
                            <History size={12} />
                            Checkpoint · turn {node.checkpoint.turn}
                            {isHead ? " · current" : ""}
                          </span>
                        )}
                        {rowReply && (
                          <span className="mt-1 line-clamp-2 text-sub leading-relaxed text-fg-muted">
                            {rowReply}
                          </span>
                        )}
                      </span>
                    </button>
                    {rowRewind && (
                      <div className="pt-1 pb-2 pl-11">
                        {/* A disabled button takes no pointer, so its tip hangs on the span around it. */}
                        <Tooltip label={rowRewind.note}>
                          {rowRewind.disabled ? (
                            <span className="inline-flex">
                              <Pill size="sm" disabled aria-label={`Rewind to before turn ${rowRewind.turn}`}>
                                <History size={12} /> Rewind here
                              </Pill>
                            </span>
                          ) : (
                            <Pill
                              size="sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                goRewind(node);
                              }}
                              aria-label={`Rewind to before turn ${rowRewind.turn}`}
                            >
                              <History size={12} /> Rewind here
                            </Pill>
                          )}
                        </Tooltip>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        <span className="-translate-x-1/2 absolute top-full left-1 mt-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/rail:opacity-100">
          <RailStep label="Next turn" disabled={current >= count - 1} onClick={() => step(1)}>
            <ChevronDown size={14} />
          </RailStep>
        </span>
      </div>
    </nav>
  );
});
