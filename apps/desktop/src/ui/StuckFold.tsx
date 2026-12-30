import "./StuckFold.css";
import type { Virtualizer } from "@tanstack/react-virtual";
import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { observeSize } from "../lib/resize";
import { useSettledState } from "../lib/useSettledState";
import { cx } from "./primitives";
import { ToolGroupRow, TurnFoldRow } from "./Rows";
import type { Row } from "./Transcript";

type Stuck = { index: number; top: number };
type Stack = { items: Stuck[]; height: number; left: number; width: number };
type Range = { index: number; last: number };
const EMPTY: Stack = { items: [], height: 0, left: 0, width: 0 };
const EMPTY_RANGES: readonly Range[] = [];

function sameStack(a: Stack, b: Stack): boolean {
  if (a === b) return true;
  if (a.height !== b.height || a.left !== b.left || a.width !== b.width || a.items.length !== b.items.length)
    return false;
  for (let i = 0; i < a.items.length; i++) {
    if (a.items[i]!.index !== b.items[i]!.index || a.items[i]!.top !== b.items[i]!.top) return false;
  }
  return true;
}

function sameRanges(a: readonly Range[], b: readonly Range[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.index !== b[i]!.index || a[i]!.last !== b[i]!.last) return false;
  }
  return true;
}

export function useStuckFold({
  rows,
  scrollRef,
  innerRef,
  virtualizer,
  topInset,
  toggleFold,
  pinned,
}: {
  rows: Row[];
  scrollRef: RefObject<HTMLDivElement | null>;
  innerRef: RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  topInset: number;
  toggleFold: (key: string) => void;
  pinned: RefObject<boolean>;
}) {
  const prevRanges = useRef<readonly Range[]>(EMPTY_RANGES);
  const ranges = useMemo(() => {
    const out: Range[] = [];
    for (let i = 0; i < rows.length; i++) {
      const { fold, group } = rows[i]!;
      let j = i + 1;
      if (fold?.open && fold.steps) while (j < rows.length && rows[j]!.inFold) j++;
      else if (group?.open) while (j < rows.length && rows[j]!.inFold === group.key) j++;
      if (j - 1 > i) out.push({ index: i, last: j - 1 });
    }
    if (out.length === 0) {
      prevRanges.current = EMPTY_RANGES;
      return EMPTY_RANGES;
    }
    if (sameRanges(prevRanges.current, out)) return prevRanges.current;
    prevRanges.current = out;
    return out;
  }, [rows]);
  const rangesRef = useRef(ranges);
  rangesRef.current = ranges;
  const topInsetRef = useRef(topInset);
  topInsetRef.current = topInset;
  const boxes = useRef<(HTMLDivElement | null)[]>([]);
  const moved = useRef(new Map<HTMLElement, number>());
  const [stack, setStack] = useSettledState<Stack>(EMPTY, sameStack);

  const updateStuck = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const activeRanges = rangesRef.current;
    const inset = topInsetRef.current;
    let offset = 0;
    if (activeRanges.length === 0) {
      setStack(EMPTY);
    } else {
      const top = el.scrollTop + inset;
      const starts = virtualizer.measurementsCache;
      const items: Stuck[] = [];
      for (const { index, last } of activeRanges) {
        const header = starts[index];
        if (!header) continue;
        const line = top + offset;
        const height = boxes.current[items.length]?.offsetHeight || 32;
        if (header.end - height > line) break;
        const end = starts[last]?.end;
        if (end === undefined || end <= line) continue;
        const shift = Math.min(0, end - line - height);
        items.push({ index, top: offset + shift });
        offset += Math.max(0, height + shift);
      }
      if (items.length === 0) {
        setStack(EMPTY);
      } else {
        const lane = innerRef.current?.getBoundingClientRect();
        const box = el.parentElement?.getBoundingClientRect();
        setStack({
          items,
          height: offset,
          left: lane && box ? lane.left - box.left : 0,
          width: lane?.width ?? el.clientWidth,
        });
      }
    }

    const headCollection = el.getElementsByClassName("rc-sticky-head");
    if (headCollection.length === 0 && moved.current.size === 0) return;
    const heads = new Set<HTMLElement>();
    for (let i = 0; i < headCollection.length; i++) heads.add(headCollection[i] as HTMLElement);
    for (const head of moved.current.keys()) {
      if (heads.has(head)) continue;
      head.style.transform = "";
      head.removeAttribute("data-stuck");
      moved.current.delete(head);
    }
    if (heads.size === 0) return;
    const line = el.getBoundingClientRect().top + inset + offset + 8;
    for (const head of heads) {
      const row = head.parentElement?.getBoundingClientRect();
      if (!row) continue;
      const natural = head.getBoundingClientRect().top - (moved.current.get(head) ?? 0);
      const by = Math.max(0, Math.min(line - natural, row.bottom - head.offsetHeight - natural));
      head.style.transform = by ? `translateY(${by}px)` : "";
      head.toggleAttribute("data-stuck", by > 0);
      if (by) moved.current.set(head, by);
      else moved.current.delete(head);
    }
  }, [virtualizer, scrollRef, innerRef, setStack]);

  useLayoutEffect(() => {
    const watched = [scrollRef.current, innerRef.current].flatMap((el) =>
      el ? [observeSize(el, updateStuck)] : [],
    );
    return () => {
      for (const stop of watched) stop();
    };
  }, [updateStuck, scrollRef, innerRef]);

  useLayoutEffect(() => {
    void topInset;
    if (ranges.length > 0 || moved.current.size > 0) updateStuck();
    else setStack(EMPTY);
  }, [ranges, topInset, updateStuck, setStack]);

  const close = useCallback(
    (index: number) => {
      const row = rows[index];
      const key = row?.fold?.key ?? row?.group?.key;
      if (!key) return;
      const el = scrollRef.current;
      const start = virtualizer.measurementsCache[index]?.start;
      const above = stack.items.findIndex((s) => s.index === index);
      const over = above > 0 ? stack.items[above]!.top : 0;
      toggleFold(key);
      if (el && start !== undefined) {
        pinned.current = false;
        requestAnimationFrame(() => {
          el.scrollTop = Math.max(0, start - topInset - over);
        });
      }
    },
    [rows, stack, toggleFold, topInset, virtualizer, scrollRef, pinned],
  );

  const stuckHeader = stack.items.length ? (
    <div
      className="pointer-events-none absolute z-10 bg-bg pt-1"
      style={{ top: topInset, left: stack.left, width: stack.width }}
    >
      <div className="mx-auto w-full max-w-[var(--rc-chat-content-max-width)]">
        <div
          className="rc-stuck pointer-events-auto relative overflow-hidden"
          style={{ height: stack.height }}
        >
          {stack.items.map((s, i) => {
            const row = rows[s.index];
            return (
              <div
                key={row?.key ?? s.index}
                ref={(el) => {
                  boxes.current[i] = el;
                }}
                className={cx("absolute inset-x-0 bg-surface px-3 py-1.5", i > 0 && "border-border border-t")}
                style={{ top: s.top, zIndex: stack.items.length - i }}
              >
                {row?.fold ? (
                  <TurnFoldRow fold={row.fold} onToggle={() => close(s.index)} />
                ) : row?.group ? (
                  <ToolGroupRow group={row.group} onToggle={() => close(s.index)} />
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  ) : null;

  return { updateStuck, stuckHeader, stuck: stack.items };
}
