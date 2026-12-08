import { formatBinding } from "../lib/keys";

// Settings › Chat › Thread header buttons: which of the thread header's buttons
// show, and in what order. One row per button, in the header's own order, each
// with a switch; a row moves by drag or by ⌥↑/↓ on the focused row, so it works
// without a pointer too. The header reads the same store field, so it changes as
// a row moves.
//
// Drag is pointer events, captured on the grip and ended on pointerup,
// pointercancel or a lost capture: the Tauri webview takes HTML5 drops itself
// (lib/native.ts), and this list sits inside Settings. Where a row lands is
// `insertIndex` in state/headerButtons.ts, which the tests cover; the store
// keeps only the shown ids, so the rows after them are the hidden ones.

import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  DEFAULT_HEADER_BUTTONS,
  HEADER_BUTTON_IDS,
  type HeaderButtonId,
  insertIndex,
  sameHeaderButtons,
} from "../state/headerButtons";
import { setHeaderButtons, useApp } from "../state/store";
import { HEADER_BUTTONS } from "./ChatView";
import type { LucideIcon } from "./icons";
import { GripVertical } from "./iconsExtra";
import { cx, Switch } from "./primitives";
import { Row } from "./settingsKit";

/** Every button, in the order the header shows them: the shown ones first, then the rest. */
function orderOf(shown: readonly HeaderButtonId[]): HeaderButtonId[] {
  return [...shown, ...HEADER_BUTTON_IDS.filter((id) => !shown.includes(id))];
}

interface Drag {
  id: HeaderButtonId;
  x: number;
  y: number;
  left: number;
  top: number;
  width: number;
}

/** Return the saved order after a drop without mutating the current order. */
export function reorderHeaderButtons(
  shown: readonly HeaderButtonId[],
  id: HeaderButtonId,
  target: { list: "shown" | "hidden"; index: number },
) {
  const next = shown.filter((item) => item !== id);
  if (target.list === "shown") next.splice(Math.min(Math.max(target.index, 0), next.length), 0, id);
  return next;
}

export function HeaderButtonsSetting() {
  const shown = useApp((s) => s.headerButtons);
  const listRef = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [drop, setDrop] = useState<{ list: "shown" | "hidden"; index: number } | null>(null);
  const landing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const order = orderOf(shown);

  useEffect(() => {
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        if (timer.current) clearTimeout(timer.current);
        landing.current = false;
        setDrag(null);
        setDrop(null);
      }
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  /** The boxes of the rows the pointer lands between, without the dragged one. */
  const rowBoxes = (except: HeaderButtonId) => {
    const list = listRef.current;
    if (!list) return { boxes: [], shown: 0 };
    const rows = [...list.querySelectorAll<HTMLElement>("[data-header-button]")].filter(
      (row) => row.dataset.headerButton !== except,
    );
    return {
      boxes: rows.map((row) => {
        const box = row.getBoundingClientRect();
        return { top: box.top, height: box.height };
      }),
      shown: rows.filter((row) => row.dataset.shown === "true").length,
    };
  };

  const onPointerMove = (e: PointerEvent) => {
    if (!drag || landing.current) return;
    setDrag({ ...drag, x: e.clientX, y: e.clientY });
    const list = listRef.current;
    if (!list) return;
    const box = list.getBoundingClientRect();
    if (
      e.clientX < box.left ||
      e.clientX > box.right ||
      e.clientY < box.top - 20 ||
      e.clientY > box.bottom + 20
    ) {
      setDrop(null);
      return;
    }
    const { boxes, shown: shownRows } = rowBoxes(drag.id);
    const index = insertIndex(boxes, e.clientY);
    // Past the last shown row is where a row goes to be hidden: the shown list keeps its order,
    // so there is nothing to insert between.
    setDrop(index < shownRows ? { list: "shown", index } : { list: "hidden", index: 0 });
  };

  const endDrag = () => {
    setDrag(null);
    setDrop(null);
  };

  const place = (id: HeaderButtonId, target: { list: "shown" | "hidden"; index: number }) => {
    setHeaderButtons(reorderHeaderButtons(shown, id, target));
  };

  const onGripDown = (e: PointerEvent<HTMLElement>, id: HeaderButtonId) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const row = e.currentTarget.closest<HTMLElement>("[data-header-button]");
    if (!row) return;
    const box = row.getBoundingClientRect();
    setDrag({
      id,
      x: e.clientX,
      y: e.clientY,
      left: box.left - e.clientX,
      top: box.top - e.clientY,
      width: box.width,
    });
    setDrop(null);
  };

  const onGripUp = () => {
    if (!drag) {
      endDrag();
      return;
    }
    const target: { list: "shown" | "hidden"; index: number } = drop ?? {
      list: shown.includes(drag.id) ? "shown" : "hidden",
      index: shown.indexOf(drag.id),
    };
    landing.current = true;
    const slot = document.querySelector<HTMLElement>("[data-header-drop-slot='active']");
    const ghost = preview.current;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const finish = () => {
      place(drag.id, target);
      landing.current = false;
      endDrag();
    };
    if (slot && ghost && !reduced) {
      const from = ghost.getBoundingClientRect();
      const to = slot.getBoundingClientRect();
      ghost.animate(
        [
          { transform: "scale(1.03)" },
          { transform: `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(1)` },
        ],
        { duration: 160, easing: "ease-out", fill: "forwards" },
      );
      timer.current = setTimeout(finish, 160);
    } else finish();
  };

  const onKeyDown = (e: KeyboardEvent, id: HeaderButtonId) => {
    if (!e.altKey) return;
    const delta = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
    if (!delta) return;
    e.preventDefault();
    const from = shown.indexOf(id);
    if (from < 0) return;
    const to = from + delta;
    if (to < 0 || to >= shown.length) return;
    const next = [...shown];
    next.splice(from, 1);
    next.splice(to, 0, id);
    setHeaderButtons(next);
  };

  const toggle = (id: HeaderButtonId, on: boolean) => {
    if (on) place(id, { list: "shown", index: shown.length });
    else setHeaderButtons(shown.filter((item) => item !== id));
  };

  const slotIndex = drop ? (drop.list === "shown" ? drop.index : shown.length) : -1;
  const rows = order.filter((id) => id !== drag?.id);
  const gap = (index: number) => (
    <div
      key={`slot-${index}`}
      data-header-drop-slot={slotIndex === index ? "active" : undefined}
      aria-hidden
      className={cx(
        "overflow-hidden motion-safe:transition-[height] motion-safe:duration-150",
        slotIndex === index ? "h-9" : "h-0",
      )}
    >
      <div className="h-full rounded-md bg-accent/10 ring-1 ring-inset ring-accent/50" />
    </div>
  );

  return (
    <>
      <Row
        title="Thread header buttons"
        reset={
          sameHeaderButtons(shown, DEFAULT_HEADER_BUTTONS)
            ? undefined
            : () => setHeaderButtons([...DEFAULT_HEADER_BUTTONS])
        }
        subtitle="Which buttons the thread header shows, and in what order."
        status={`Drag a row to move it, or press ${formatBinding("alt+up")} or ${formatBinding("alt+down")}.`}
      />
      <div className="@container px-4 pt-3 pb-4">
        <div
          ref={listRef}
          role="list"
          aria-label="Buttons in the thread header"
          className="relative flex flex-col rounded-lg bg-fill-subtle/50 p-1"
        >
          {rows.map((id, index) => (
            <div key={id}>
              {gap(index)}
              <HeaderButtonRow
                id={id}
                shown={shown.includes(id)}
                dragging={false}
                onGripDown={onGripDown}
                onGripMove={onPointerMove}
                onGripUp={onGripUp}
                onGripCancel={() => {
                  if (!landing.current) endDrag();
                }}
                onKeyDown={onKeyDown}
                onToggle={toggle}
              />
            </div>
          ))}
          {gap(rows.length)}
          {shown.length === 0 && (
            <p className="px-2 py-2 text-callout text-fg-faint">
              Every button is off: the header shows only its title.
            </p>
          )}
        </div>
      </div>
      {drag &&
        // In the body: the settings page sits in a size container, which would make
        // `fixed` relative to it instead of the window.
        (() => {
          const entry = HEADER_BUTTONS[drag.id];
          const Icon = entry.icon;
          return createPortal(
            <div
              ref={preview}
              aria-hidden
              className="pointer-events-none fixed z-50 flex h-9 items-center gap-2 rounded-md bg-surface-2 px-1.5 text-body shadow-2 motion-safe:scale-[1.03]"
              style={{ left: drag.x + drag.left, top: drag.y + drag.top, width: drag.width }}
            >
              <GripVertical size={13} className="mx-1 shrink-0 text-fg-faint" />
              <Icon size={14} className="shrink-0 text-fg-muted" />
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              <span className="px-2 text-caption text-fg-muted">
                {drop?.list === "hidden" ? "Hide" : "Show"}
              </span>
            </div>,
            document.body,
          );
        })()}
    </>
  );
}

function HeaderButtonRow({
  id,
  shown,
  dragging,
  onGripDown,
  onGripMove,
  onGripUp,
  onGripCancel,
  onKeyDown,
  onToggle,
}: {
  id: HeaderButtonId;
  shown: boolean;
  dragging: boolean;
  onGripDown: (e: PointerEvent<HTMLElement>, id: HeaderButtonId) => void;
  onGripMove: (e: PointerEvent) => void;
  onGripUp: (e: PointerEvent<HTMLElement>) => void;
  onGripCancel: () => void;
  onKeyDown: (e: KeyboardEvent, id: HeaderButtonId) => void;
  onToggle: (id: HeaderButtonId, on: boolean) => void;
}) {
  const entry = HEADER_BUTTONS[id];
  const Icon: LucideIcon = entry.icon;
  return (
    <div
      role="listitem"
      data-header-button={id}
      data-shown={shown ? "true" : "false"}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the row takes ⌥↑/⌥↓ to reorder, so it has to hold focus
      tabIndex={0}
      onKeyDown={(e) => onKeyDown(e, id)}
      className={cx(
        "flex h-9 items-center gap-2 rounded-md px-1.5 text-body hover:bg-fill",
        dragging && "bg-fill-strong opacity-30",
      )}
    >
      <span
        aria-hidden
        onPointerDown={(e) => onGripDown(e, id)}
        onPointerMove={onGripMove}
        onPointerUp={onGripUp}
        onPointerCancel={onGripCancel}
        onLostPointerCapture={onGripCancel}
        className="flex size-5 shrink-0 cursor-grab touch-none items-center justify-center text-fg-faint hover:text-fg-muted active:cursor-grabbing"
      >
        <GripVertical size={13} />
      </span>
      <Icon size={14} className="shrink-0 text-fg-muted" />
      <span className={cx("min-w-0 flex-1 truncate", !shown && "text-fg-muted")}>{entry.label}</span>
      <Switch
        label={`Show ${entry.label} in the thread header`}
        checked={shown}
        onChange={(on) => onToggle(id, on)}
      />
    </div>
  );
}
