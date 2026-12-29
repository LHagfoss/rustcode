// The menus and panels the composer hangs off itself: the model picker, the +, folder, permissions
// and usage menus. Each one is anchored to the control that opened it, 8px off that control's own
// edge (`CARD_GAP`), so a panel reads as coming out of the button pressed and not out of the card it
// happens to sit in. A panel opens `top` unless a menu asks for a side; only the alignment follows
// the control — `start` on the card's left half, `end` on its right — so a panel opens inward and
// stays inside the window. Radix still measures the room as `--radix-popper-available-height`
// against the chat pane, so a short window shrinks the panel instead of moving it. When the panel
// closes it hands focus back to its control, unless the user pressed elsewhere: that press already
// said where focus belongs (the field, another button).

import { Popover } from "radix-ui";
import {
  type ButtonHTMLAttributes,
  type CSSProperties,
  cloneElement,
  createContext,
  isValidElement,
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cx, menuItem, menuQuickActionKeys, surfaceCollisionPadding, Tooltip } from "./primitives";
import { TITLEBAR_HEIGHT } from "./Titlebar";

/** Anything floating-ui can position against: here, the control that opens a panel. */
interface Measurable {
  getBoundingClientRect(): DOMRect;
}

/** The gap between a control and its panel, and between the card and what hangs off it
 * (docs/design.md › Composer). */
const CARD_GAP = 8;

/** The room under the composer's strip a menu needs before it opens downward instead of up. */
const FOOTER_ROOM = 280;

/** The room above a control elsewhere in the app before its panel opens upward rather than down. */
const PANEL_ROOM = 280;

/** Which side a panel opens on. Under the composer's card it is the side the menu asked for, else `top`
 * — or `bottom` in the strip when the window has room under it; the panel then shrinks to the room
 * rather than turning away from the side the user pointed at. A control elsewhere in the app (a row
 * of Thread info, whose card scrolls its own content) opens on the side that has the room. */
export function panelSide(
  anchorTop: number,
  wanted: "top" | "bottom" | undefined,
  roomBelow: number,
  composer: { card: boolean; strip: boolean },
): "top" | "bottom" {
  const roomAbove = anchorTop - TITLEBAR_HEIGHT - surfaceCollisionPadding;
  if (composer.card) return wanted ?? (composer.strip && roomBelow >= FOOTER_ROOM ? "bottom" : "top");
  const preferred = wanted ?? (roomAbove >= PANEL_ROOM ? "top" : "bottom");
  const room = preferred === "top" ? roomAbove : roomBelow;
  if (room >= PANEL_ROOM) return preferred;
  return preferred === "top" ? "bottom" : "top";
}

/**
 * The room a panel is measured against: the chat pane, not the control's nearest clipping ancestor.
 * A row of Thread info sits in a card that scrolls its own content, and measuring against that card
 * left the panel only the few px above the row, so it scrolled instead of showing its rows.
 */
function paneBoundary(): Element | undefined {
  return typeof document === "undefined"
    ? undefined
    : (document.querySelector<HTMLElement>("main") ?? undefined);
}

/** The composer card a control sits in: the one surface its panels relate to. A control elsewhere in
 * the app (a row of Thread info) has none, and is measured against itself alone. */
function findCard(from?: Element | null): HTMLElement | null {
  return from?.closest<HTMLElement>(".rc-composer") ?? null;
}

export interface CardTriggerProps {
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
  "aria-haspopup": "menu" | "dialog";
  "aria-expanded": boolean;
  "data-state": "open" | "closed";
}

const CloseContext = createContext<() => void>(() => {});

/** Closes the panel a row sits in: what a row does after it has done its work. */
export function useCardPopoverClose() {
  return useContext(CloseContext);
}

/**
 * A panel anchored to the composer card. `trigger` is a plain element: it keeps its own look and
 * gets the click, ARIA and open state the panel needs put on it on the way through, and the
 * tooltip it would have had. When the panel closes, focus goes back to it.
 */
export function CardPopover({
  trigger,
  tooltip,
  children,
  align,
  side,
  className,
  style,
  label,
  role = "menu",
  open: controlledOpen,
  onOpenChange,
  onEscapeKeyDown,
  onKeyDown,
  onOpenAutoFocus,
  avoidCollisions = false,
  collisionBoundary,
  anchorToTrigger = false,
}: {
  /** The pill that opens it: the panel hangs off this control's own box. */
  trigger: ReactElement<CardTriggerProps & Record<string, unknown>>;
  tooltip?: ReactNode;
  children: ReactNode;
  /**
   * Left unset, the panel opens inward: toward the middle of the composer card its control sits in,
   * or of the window for a control outside the composer (the thread info panel).
   */
  align?: "start" | "center" | "end";
  /**
   * Which side of the control the panel opens on. Set, it is pinned there; left unset, the composer
   * strip's menus open downward when the window has room under them and upward when it does not,
   * and every other panel opens `top`.
   */
  side?: "top" | "bottom";
  className?: string;
  style?: CSSProperties;
  /** Names the panel for screen readers, where the trigger's own label is not enough. */
  label?: string;
  /** `menu` for a list of rows, `dialog` for a panel of controls. */
  role?: "menu" | "dialog";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onOpenAutoFocus?: (event: Event) => void;
  /**
   * Off by default: a card menu stays above its control and shrinks to the room it has, rather than
   * flipping under the control to a place the user did not point at.
   */
  avoidCollisions?: boolean;
  collisionBoundary?: Element;
  /** Anchor directly to the trigger button instead of expanding to the enclosing composer card. */
  anchorToTrigger?: boolean;
}) {
  const [uncontrolled, setUncontrolled] = useState(false);
  const open = controlledOpen ?? uncontrolled;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolled(next);
    onOpenChange?.(next);
  };
  // The control this panel hangs off, and the card it sits in: the pill gives the position, the
  // card which side of itself the panel should open on.
  const card = useRef<HTMLElement | null>(null);
  const pill = useRef<HTMLElement | null>(null);
  const [aligned, setAligned] = useState<"start" | "end">("start");
  const [placed, setPlaced] = useState<"top" | "bottom">(side ?? "top");
  // Whether the press that closed the panel landed outside it: that press chose where focus goes,
  // and pulling it back to the pill would take the caret out of the field the user just clicked.
  const closedOutside = useRef(false);
  const anchorTrigger = useRef(anchorToTrigger);
  anchorTrigger.current = anchorToTrigger;
  const anchor = useRef<Measurable>({
    getBoundingClientRect: () => {
      const button = pill.current;
      if (!button) return new DOMRect();
      const rect = button.getBoundingClientRect();
      if (anchorTrigger.current || button.closest(".rc-composer-footer")) return rect;
      const box = card.current ?? findCard(button);
      if (!box) return rect;
      const bounds = box.getBoundingClientRect();
      const top = Math.min(rect.top, bounds.top);
      const bottom = Math.max(rect.bottom, bounds.bottom);
      return new DOMRect(rect.left, top, rect.width, bottom - top);
    },
  });
  // The trigger's own ref, kept: a panel the app opens itself (`/model`) has no press to measure
  // from, so the node has to be known from the moment it mounts.
  const ownRef = (trigger.props as { ref?: Ref<HTMLElement> }).ref;
  const attachPill = useCallback(
    (node: HTMLElement | null) => {
      pill.current = node;
      card.current = node ? findCard(node) : null;
      if (typeof ownRef === "function") ownRef(node);
      else if (ownRef) (ownRef as { current: HTMLElement | null }).current = node;
    },
    [ownRef],
  );
  // Which way the panel grows: away from the window's edge, from the card's own middle.
  useLayoutEffect(() => {
    if (!open) return;
    const button = pill.current;
    if (!button) return;
    const at = button.getBoundingClientRect();
    const inCard = button.closest<HTMLElement>(".rc-composer")?.getBoundingClientRect();
    const middle = inCard ? inCard.left + inCard.width / 2 : window.innerWidth / 2;
    setAligned(at.left + at.width / 2 > middle ? "end" : "start");
    const strip = button.closest(".rc-composer-footer");
    const inComposer = !!(card.current ?? button.closest(".rc-composer"));
    setPlaced(panelSide(at.top, side, window.innerHeight - at.bottom, { card: inComposer, strip: !!strip }));
  }, [open, side]);
  // Every panel opens fresh: the last one's outside press says nothing about this one.
  useEffect(() => {
    if (open) closedOutside.current = false;
  }, [open]);

  const element = isValidElement(trigger)
    ? cloneElement(trigger, {
        ref: attachPill,
        onClick: (event: ReactMouseEvent<HTMLElement>) => {
          (trigger.props.onClick as CardTriggerProps["onClick"] | undefined)?.(event);
          setOpen(!open);
        },
        "aria-haspopup": role === "menu" ? "menu" : "dialog",
        "aria-expanded": open,
        "data-state": open ? "open" : "closed",
      } as CardTriggerProps & Record<string, unknown>)
    : trigger;

  return (
    <Popover.Root open={open} onOpenChange={setOpen} modal={false}>
      {tooltip ? (
        <Tooltip label={tooltip} side="bottom">
          {element}
        </Tooltip>
      ) : (
        element
      )}
      <Popover.Anchor virtualRef={anchor} />
      <Popover.Portal>
        <Popover.Content
          updatePositionStrategy="always"
          side={placed}
          align={align ?? aligned}
          sideOffset={CARD_GAP}
          collisionPadding={{
            top: TITLEBAR_HEIGHT + surfaceCollisionPadding,
            right: surfaceCollisionPadding,
            bottom: surfaceCollisionPadding,
            left: surfaceCollisionPadding,
          }}
          collisionBoundary={open ? (collisionBoundary ?? paneBoundary()) : undefined}
          avoidCollisions={avoidCollisions}
          role={role}
          aria-label={label}
          onEscapeKeyDown={onEscapeKeyDown}
          onKeyDown={onKeyDown}
          onOpenAutoFocus={onOpenAutoFocus}
          onInteractOutside={(event) => {
            // Pressing the pill itself is not an outside press: Radix leaves the panel open for it
            // and the pill's own click closes it, focus landing where the press already went.
            const target = event.target as Node | null;
            if (target && pill.current?.contains(target)) return;
            closedOutside.current = true;
          }}
          onCloseAutoFocus={(event) => {
            // Never hand focus to the panel's own closing budget; this decides where it goes.
            event.preventDefault();
            if (closedOutside.current) {
              closedOutside.current = false;
              // The press that closed it usually focused what it landed on. A press that left
              // nothing focused (a platform that does not focus a clicked button) still needs the
              // pill, so the composer keeps a focus target.
              const active = document.activeElement;
              if (active && active !== document.body) return;
            }
            if (
              document.activeElement?.closest(
                '[data-radix-popper-content-wrapper], [aria-haspopup][aria-expanded="true"]',
              )
            )
              return;
            pill.current?.focus();
          }}
          style={style}
          className={cx(
            // No panel scrolls sideways: the drill motion slides a page a few px, and the card
            // must not grow a horizontal scrollbar for those 220ms.
            "elevated rounded-menu z-40 max-h-[var(--radix-popper-available-height,80vh)] max-w-[calc(100vw-16px)] overflow-x-hidden overflow-y-auto p-2 outline-none",
            className,
          )}
        >
          <CloseContext.Provider value={() => setOpen(false)}>{children}</CloseContext.Provider>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * A row in a `CardPopover` menu: the shared menu row, closed by the panel after it runs.
 * `close={false}` keeps the panel open for a row that changes something in place (an effort step).
 *
 * A popover is not a Radix menu, so nothing sets `data-highlighted` on its rows: the row takes the
 * menu's `bg-accent/12` from the pointer and from keyboard focus itself. `index.css` times both at the
 * one hover pair (in 60ms, out 120ms), so a popover's rows answer exactly as a Radix menu's do.
 */
export function CardMenuItem({
  onSelect,
  close = true,
  className,
  children,
  onClick,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { onSelect: () => void; close?: boolean }) {
  const onClose = useCardPopoverClose();
  return (
    <button
      type="button"
      role="menuitem"
      data-menu-row=""
      {...rest}
      // After the spread: a `Tooltip` wrapping a row hands it a Slot `onClick` that dismisses
      // the tip, and a spread placed after a handler would replace the row's own.
      onClick={(event) => {
        onSelect();
        if (close) onClose();
        onClick?.(event);
      }}
      className={cx(
        menuItem,
        "hover:bg-accent/12 focus-visible:bg-accent/12 disabled:hover:bg-transparent",
        className,
      )}
    >
      {children}
    </button>
  );
}

/**
 * Arrow keys, Home and End move focus down a panel's rows: the keyboard half of a menu that is a
 * popover rather than Radix's own menu. Enter and Space are the rows' own buttons.
 */
export function menuKeys(event: ReactKeyboardEvent<HTMLElement>) {
  if (menuQuickActionKeys(event)) return;
  const panel = event.currentTarget;
  const rows = [...panel.querySelectorAll<HTMLElement>("[data-menu-row], [role='option']")].filter(
    (row) => !row.hasAttribute("disabled") && !row.closest("[data-menu-static]"),
  );
  if (!rows.length) return;
  const current = document.activeElement;
  // A group of side-by-side controls (`data-menu-group`) is one stop for ↑↓: the group's own row,
  // whichever of its controls holds focus, since ←→ walk inside it.
  const group = current instanceof HTMLElement ? current.closest("[data-menu-group]") : null;
  const stop = group?.querySelector<HTMLElement>("[data-menu-row]");
  const at = current instanceof HTMLElement ? rows.indexOf(current) : -1;
  const from = at < 0 && stop ? rows.indexOf(stop) : at;
  const focus = (index: number) => {
    const row = rows[(index + rows.length) % rows.length];
    if (!row) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  };
  if (event.key === "ArrowDown") focus(from < 0 ? 0 : from + 1);
  else if (event.key === "ArrowUp") focus(from < 0 ? rows.length - 1 : from - 1);
  else if (event.key === "Home") focus(0);
  else if (event.key === "End") focus(rows.length - 1);
  else return;
  event.preventDefault();
}
