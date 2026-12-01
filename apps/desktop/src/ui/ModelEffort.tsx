import { type PointerEvent as ReactPointerEvent, type RefObject, useEffect, useRef, useState } from "react";
import { effortLabel } from "../acp/types";
import { CardMenuItem } from "./cardPopover";
import { Check, ChevronDown, Lock, UserRound, Zap } from "./icons";
import { cx, Switch } from "./primitives";

/** One login row in the card: a named account, or a thread's own state. */
export interface AccountChip {
  /** The account to run on; `null` is the harness's own sign-in, `undefined` a login that is gone. */
  id: string | null | undefined;
  name: string;
  selected: boolean;
  /** A login removed from Settings: shown as the thread's state, never pressed. */
  gone?: boolean;
  /** The plan read found this login signed out: rows say so and are muted. */
  signedOut?: boolean;
  /** What is left of the login's shortest plan window, in percent, when a plan read has it. */
  left?: number | null;
}

/** The slider's knob, in px: the track keeps half of it free at each end. */
const KNOB_PX = 24;

/**
 * The level a press lands on: the step nearest `x` px along a track `width` px wide with `count`
 * evenly spaced steps, whose first and last sit half a knob in from the ends.
 */
export function effortStepAt(x: number, width: number, count: number): number {
  if (count <= 1) return 0;
  const span = Math.max(1, width - KNOB_PX);
  const at = Math.min(1, Math.max(0, (x - KNOB_PX / 2) / span));
  return Math.round(at * (count - 1));
}

/** The level a key moves to, or null for a key the slider leaves alone. */
export function effortStepKey(key: string, index: number, count: number): number | null {
  const last = Math.max(0, count - 1);
  const next =
    key === "ArrowRight" || key === "ArrowUp"
      ? index + 1
      : key === "ArrowLeft" || key === "ArrowDown"
        ? index - 1
        : key === "Home"
          ? 0
          : key === "End"
            ? last
            : null;
  return next === null ? null : Math.min(last, Math.max(0, next));
}

/**
 * The effort levels as one stepped track: a dot per level, the range up to the level in `accent`,
 * a white knob (docs/design.md › Active controls). A press or a drag lands on the nearest level and
 * is written on release; the arrow keys, Home and End step it.
 */
export function EffortSlider({
  levels,
  value,
  onChange,
}: {
  levels: string[];
  value: string | null | undefined;
  onChange: (level: string) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const index = Math.max(0, levels.indexOf(value ?? ""));
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag ?? index;
  const last = levels.length - 1;
  const share = last > 0 ? shown / last : 0;
  const stepAt = (event: ReactPointerEvent) => {
    const box = track.current?.getBoundingClientRect();
    return box ? effortStepAt(event.clientX - box.left, box.width, levels.length) : shown;
  };
  const commit = (at: number) => {
    const level = levels[at];
    if (level && level !== value) onChange(level);
  };
  return (
    <div
      ref={track}
      role="slider"
      tabIndex={0}
      data-menu-row=""
      aria-label="Effort"
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={shown}
      aria-valuetext={effortLabel(levels[shown] ?? "")}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag(stepAt(event));
      }}
      onPointerMove={(event) => {
        if (drag !== null) setDrag(stepAt(event));
      }}
      onPointerUp={(event) => {
        commit(stepAt(event));
        setDrag(null);
      }}
      onPointerCancel={() => setDrag(null)}
      onKeyDown={(event) => {
        const next = effortStepKey(event.key, index, levels.length);
        if (next === null) return;
        event.preventDefault();
        event.stopPropagation();
        commit(next);
      }}
      className="relative h-6 shrink-0 cursor-pointer touch-none rounded-full bg-fill"
    >
      <div
        aria-hidden
        className="absolute inset-y-0 left-0 rounded-full bg-accent/70 transition-[width] duration-200 ease-snappy"
        style={{ width: `calc(${share} * (100% - ${KNOB_PX}px) + ${KNOB_PX}px)` }}
      />
      {levels.map((level, i) => (
        <span
          key={level}
          aria-hidden
          className={cx(
            "absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full",
            i <= shown ? "bg-accent-fg/50" : "bg-fg/30",
          )}
          style={{ left: `calc(${last ? i / last : 0} * (100% - ${KNOB_PX}px) + ${KNOB_PX / 2}px)` }}
        />
      ))}
      <span
        aria-hidden
        className={cx(
          "absolute top-0 size-6 rounded-full bg-knob shadow-knob transition-[left,scale] duration-200 ease-snappy",
          drag !== null && "scale-110",
        )}
        style={{ left: `calc(${share} * (100% - ${KNOB_PX}px))` }}
      />
    </div>
  );
}

/** Whether a chip can be pressed: not while a turn runs, not a login that is gone or signed out. */
function chipPressable(chip: AccountChip, disabled: boolean): boolean {
  return !disabled && !chip.gone && !chip.signedOut;
}

function PlanLeft({ chip }: { chip: AccountChip }) {
  if (chip.signedOut) return <span className="shrink-0 text-caption text-fg-faint">Signed out</span>;
  if (chip.left == null) return null;
  return (
    <span className={cx("shrink-0 text-caption tabular", chip.left < 20 ? "text-warning" : "text-fg-faint")}>
      {chip.left}% left
    </span>
  );
}

/**
 * The card's foot, under the model list: the current model's effort as a stepped slider, Fast mode
 * when the thread's model has it, and the harness's login. The model and its effort are chosen in
 * one card with no step between them. A login with others beside it opens the list of them in
 * place. A printed character goes to the model search (`onType`).
 */
export function EffortSection({
  model,
  levels,
  effort,
  effortReason,
  effortIsRequested,
  fast,
  fastOn,
  accounts,
  accountsDisabled,
  onEffort,
  onFast,
  onPickAccount,
  onType,
  focusAsk,
  askTick,
}: {
  model: string;
  levels: string[];
  effort?: string | null;
  effortReason?: string;
  effortIsRequested: boolean;
  fast: boolean;
  fastOn: boolean;
  accounts: AccountChip[];
  accountsDisabled: boolean;
  onEffort: (effort: string) => void;
  onFast: (on: boolean) => void;
  onPickAccount: (id: string | null) => void;
  /** Hands a printed character to the model search. */
  onType: (char: string) => void;
  /** Set while a model was just picked: focus follows to the slider as the level settles. */
  focusAsk: RefObject<boolean>;
  /** Changes with every model pick, so picking the model already run asks again. */
  askTick: number;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [showAccounts, setShowAccounts] = useState(false);
  const showLevels = !effortReason && levels.length > 0;
  const choosable = accounts.length > 1;
  const account = accounts.find((chip) => chip.selected) ?? accounts[0];
  // biome-ignore lint/correctness/useExhaustiveDependencies: refocus when the model or level changes
  useEffect(() => {
    if (!focusAsk.current) return;
    root.current?.querySelector<HTMLElement>("[data-menu-row]")?.focus({ preventScroll: true });
  }, [model, effort, askTick]);
  if (!showLevels && !effortReason && !fast && !account) return null;
  return (
    <div
      ref={root}
      role="group"
      aria-label={`Effort and account for ${model}`}
      data-traits=""
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key.length === 1 && event.key !== " ") {
          event.preventDefault();
          onType(event.key);
        }
      }}
      className="m-1.5 mt-0 flex shrink-0 flex-col gap-2 rounded-lg bg-fill-subtle p-3"
    >
      {(showLevels || effortReason) && (
        <div className="flex items-baseline gap-1.5 text-sub">
          <span className="text-fg-faint">{effortIsRequested ? "Requested effort" : "Effort"}</span>
          {showLevels && (
            <span className="ms-auto font-medium text-fg">{effort ? effortLabel(effort) : "Default"}</span>
          )}
        </div>
      )}
      {effortReason && (
        <p className="flex items-start gap-1.5 text-caption text-fg-faint">
          <Lock size={10} className="mt-[2px] shrink-0" />
          <span>{effortReason}</span>
        </p>
      )}
      {showLevels && levels.length > 1 && <EffortSlider levels={levels} value={effort} onChange={onEffort} />}
      {showLevels && effortIsRequested && (
        <p className="text-caption text-fg-faint">
          Your model and provider determine which levels apply. Some models still think with Off selected.
        </p>
      )}
      {fast && (
        <div className="flex items-center gap-2 text-sub">
          <Zap size={13} className="shrink-0 text-fg-muted" fill={fastOn ? "currentColor" : "none"} />
          <span className="min-w-0 flex-1 truncate">Fast mode</span>
          <Switch checked={fastOn} onChange={onFast} label="Fast mode" />
        </div>
      )}
      {account &&
        (choosable ? (
          <button
            type="button"
            data-menu-row=""
            aria-expanded={showAccounts}
            onClick={() => setShowAccounts(!showAccounts)}
            className="-mx-2 -my-1 flex items-center gap-2 rounded-md px-2 py-1 text-left text-sub hover:bg-fill focus-visible:bg-fill"
          >
            <UserRound size={12} strokeWidth={1.75} className="shrink-0 text-fg-muted" />
            <span title={account.name} className="min-w-0 flex-1 truncate">
              {account.name}
            </span>
            <PlanLeft chip={account} />
            <ChevronDown
              size={12}
              className={cx("shrink-0 text-fg-faint transition-transform", showAccounts && "rotate-180")}
            />
          </button>
        ) : (
          <div className="flex items-center gap-2 text-sub">
            <UserRound size={12} strokeWidth={1.75} className="shrink-0 text-fg-muted" />
            <span title={account.name} className="min-w-0 flex-1 truncate">
              {account.name}
            </span>
            <PlanLeft chip={account} />
          </div>
        ))}
      {choosable && showAccounts && (
        <div role="menu" aria-label="Account" className="-mx-2 -mt-1.5 flex flex-col">
          {accountsDisabled && (
            <p className="px-2 pb-1 text-caption text-fg-faint">Stop the turn to switch</p>
          )}
          {accounts.map((chip) => {
            const pressable = chipPressable(chip, accountsDisabled);
            return (
              <CardMenuItem
                key={chip.id ?? chip.name}
                role="menuitemradio"
                aria-checked={chip.selected}
                aria-label={chip.signedOut ? `${chip.name} (not signed in)` : undefined}
                close={false}
                disabled={!pressable}
                onSelect={() => {
                  if (chip.id !== undefined) onPickAccount(chip.id);
                  setShowAccounts(false);
                }}
                className={cx(
                  "text-sub disabled:cursor-default",
                  !pressable && !chip.selected && "opacity-40",
                  chip.signedOut && "text-fg-faint",
                  chip.gone && "italic",
                )}
              >
                <span title={chip.name} className="min-w-0 flex-1 truncate">
                  {chip.name}
                </span>
                <PlanLeft chip={chip} />
                <Check
                  size={13}
                  strokeWidth={2.5}
                  className={cx("shrink-0 text-accent", !chip.selected && "invisible")}
                />
              </CardMenuItem>
            );
          })}
        </div>
      )}
    </div>
  );
}
