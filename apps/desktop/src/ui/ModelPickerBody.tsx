import { useReducedMotion } from "motion/react";
import * as m from "motion/react-m";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { effortLabel } from "../acp/types";
import {
  modelKey,
  readModelHistory,
  recentModels,
  rememberModel,
  writeModelHistory,
} from "../lib/modelHistory";
import { modelIconHarness } from "../lib/modelNames";
import { matchModels } from "../lib/modelSearch";
import { CardMenuItem, menuKeys } from "./cardPopover";
import { HarnessIcon } from "./HarnessIcon";
import { Check, Lock, Plus, RefreshCw, Settings2, UserRound, Zap } from "./icons";
import {
  type AccountChip,
  CARD_MAX,
  type ModelGroup,
  modelDisplayName,
  modelProviderOf,
} from "./ModelPicker";
import { repeatedModelNames } from "./modelDuplicates";
import { AnimatedSwapText, MotionRoot } from "./motion";
import { cx, MenuSearchField, menuLabel, menuSeparator, Switch, Tooltip } from "./primitives";

function chipPressable(chip: AccountChip, disabled: boolean): boolean {
  return !disabled && !chip.gone && !chip.signedOut;
}

export function effortFraction(x: number, left: number, width: number, steps: number) {
  if (steps <= 0) return 0.5;
  return Math.min(1, Math.max(0, (x - left - 14) / Math.max(1, width - 28)));
}

export function effortColor(level: string) {
  switch (level.toLowerCase()) {
    case "off":
    case "none":
    case "default":
      return "var(--rc-text-faint)";
    case "minimal":
    case "low":
      return "var(--rc-success)";
    case "high":
      return "color-mix(in oklab, var(--rc-accent), var(--rc-chart-violet))";
    case "xhigh":
      return "var(--rc-chart-violet)";
    case "max":
    case "ultra":
    case "persistent":
      return "var(--rc-effort-peak)";
    default:
      return "var(--rc-accent)";
  }
}

function EffortSlider({
  levels,
  effort,
  onEffort,
  onPreview,
}: {
  levels: string[];
  effort?: string | null;
  onEffort: (effort: string) => Promise<void>;
  onPreview?: (effort: string | null) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const commitId = useRef(0);
  const currentIdx = Math.max(0, effort ? levels.indexOf(effort) : 0);
  const [dragStep, setDragStep] = useState<number | null>(null);
  const reduce = useReducedMotion();
  const drag = useRef<{ id: number; left: number; width: number; step: number } | null>(null);
  const maxIdx = levels.length - 1;
  const activeIdx = dragStep ?? currentIdx;
  const prevIdx = useRef(activeIdx);
  const labelDir = useRef(1);
  if (activeIdx !== prevIdx.current) {
    labelDir.current = activeIdx > prevIdx.current ? 1 : -1;
    prevIdx.current = activeIdx;
  }
  const fraction = maxIdx > 0 ? currentIdx / maxIdx : 0.5;
  const activeLevel = levels[activeIdx] ?? levels[0] ?? "";
  const color = effortColor(activeLevel);
  const position = `var(--drag, ${fraction})`;
  const timing = reduce ? "none" : "transform 240ms cubic-bezier(.22,1,.36,1)";

  useEffect(() => {
    track.current?.focus({ preventScroll: true });
    return () => {
      commitId.current += 1;
      onPreview?.(null);
    };
  }, [onPreview]);

  const preview = (element: HTMLDivElement, x: number) => {
    const state = drag.current;
    if (!state) return;
    const value = effortFraction(x, state.left, state.width, maxIdx);
    element.style.setProperty("--drag", String(value));
    const step = Math.round(value * maxIdx);
    if (step === state.step) return;
    state.step = step;
    setDragStep(step);
    onPreview?.(levels[step] ?? null);
  };

  const cancel = () => {
    drag.current = null;
    track.current?.style.removeProperty("--drag");
    track.current?.style.removeProperty("--effort-move");
    setDragStep(null);
    onPreview?.(null);
  };

  const commitStep = async (idx: number) => {
    const next = levels[idx];
    if (next) {
      await onEffort(next);
    }
  };

  return (
    <MotionRoot>
      <div className="px-2 pt-1.5 pb-2">
        <div className="mb-3 flex items-center justify-between gap-2">
          <span className="text-caption text-fg-faint">Effort</span>
          <AnimatedSwapText
            value={effortLabel(activeLevel)}
            direction={labelDir.current}
            wheel
            className="min-w-0 font-medium text-callout text-fg"
            textClassName="truncate text-right"
          />
        </div>
        <div
          ref={track}
          role="slider"
          tabIndex={0}
          aria-label="Effort"
          aria-valuemin={0}
          aria-valuemax={levels.length - 1}
          aria-valuenow={activeIdx}
          aria-valuetext={effortLabel(activeLevel)}
          onPointerDown={(event) => {
            if (event.button !== 0 || drag.current) return;
            commitId.current += 1;
            const element = event.currentTarget;
            const { left, width } = element.getBoundingClientRect();
            element.setPointerCapture(event.pointerId);
            element.style.setProperty("--effort-move", "transform 0s");
            drag.current = { id: event.pointerId, left, width, step: -1 };
            preview(element, event.clientX);
          }}
          onPointerMove={(event) => {
            if (drag.current?.id === event.pointerId) preview(event.currentTarget, event.clientX);
            else if (!drag.current) {
              const { left, width } = event.currentTarget.getBoundingClientRect();
              const index = Math.round(effortFraction(event.clientX, left, width, maxIdx) * maxIdx);
              event.currentTarget.title = effortLabel(levels[index] ?? "");
            }
          }}
          onPointerUp={(event) => {
            const state = drag.current;
            if (state?.id !== event.pointerId) return;
            const value = effortFraction(event.clientX, state.left, state.width, maxIdx);
            const step = Math.round(value * maxIdx);
            const id = ++commitId.current;
            drag.current = null;
            event.currentTarget.style.setProperty("--drag", String(maxIdx > 0 ? step / maxIdx : 0.5));
            setDragStep(step);
            onPreview?.(levels[step] ?? null);
            void commitStep(step).finally(() => {
              if (commitId.current === id) cancel();
            });
          }}
          onLostPointerCapture={(event) => {
            if (drag.current?.id === event.pointerId) cancel();
          }}
          onPointerCancel={(event) => {
            if (drag.current?.id === event.pointerId) cancel();
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
              event.preventDefault();
              commitStep(Math.max(0, currentIdx - 1));
            } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
              event.preventDefault();
              commitStep(Math.min(levels.length - 1, currentIdx + 1));
            } else if (event.key === "Home") {
              event.preventDefault();
              commitStep(0);
            } else if (event.key === "End") {
              event.preventDefault();
              commitStep(levels.length - 1);
            }
          }}
          className="relative flex h-7 w-full cursor-pointer select-none items-center rounded-full"
          style={{ touchAction: "none" }}
        >
          <div
            className="relative h-6 w-full overflow-hidden rounded-full bg-fill"
            style={{ boxShadow: "inset 0 0 0 1px var(--color-separator)" }}
          >
            <div
              style={{
                transform: `translateX(calc((${position} - 1) * (100% - 28px)))`,
                backgroundColor: color,
                transition: reduce
                  ? "none"
                  : `background-color 180ms ease, ${dragStep === null ? `var(--effort-move, ${timing})` : "transform 0s"}`,
              }}
              className="pointer-events-none absolute inset-0 rounded-full"
            />
            {levels.map((level, i) => {
              const dotFrac = levels.length > 1 ? i / maxIdx : 0.5;
              const filled = i < activeIdx;
              return (
                <span
                  key={level}
                  aria-hidden
                  style={{
                    left: `calc(${dotFrac * 100}% + ${14 - dotFrac * 28}px)`,
                    transform: "translate(-50%, -50%)",
                    opacity: filled ? 0.6 : 0.45,
                  }}
                  className={cx(
                    "pointer-events-none absolute top-1/2 size-1 rounded-full",
                    filled ? "bg-fg" : "bg-fg-faint",
                  )}
                />
              );
            })}
          </div>
          <div
            style={{
              transform: `translateX(calc(${position} * 100%))`,
              transition: dragStep === null ? `var(--effort-move, ${timing})` : "none",
            }}
            className="pointer-events-none absolute inset-y-0 right-7 left-0"
          >
            <m.div
              initial={false}
              animate={{ scale: !reduce && dragStep !== null ? 1.18 : 1 }}
              transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 540, damping: 24 }}
              className="size-7 rounded-full border border-separator bg-fg"
            />
          </div>
        </div>
      </div>
    </MotionRoot>
  );
}

function AccountRows({
  accounts,
  accountsDisabled,
  onPickAccount,
}: {
  accounts: AccountChip[];
  accountsDisabled: boolean;
  onPickAccount: (id: string | null) => void;
}) {
  const choosable = accounts.length > 1;
  return (
    <>
      <div className={cx(menuLabel, "flex items-baseline gap-1.5")}>
        <span>Account</span>
        {accountsDisabled && choosable && (
          <span className="ms-auto min-w-0 truncate">Stop the turn to switch</span>
        )}
      </div>
      {accounts.map((chip) => {
        const pressable = choosable && chipPressable(chip, accountsDisabled);
        const row = (
          <>
            <UserRound size={12} strokeWidth={1.75} className="shrink-0 text-fg-muted" />
            <span title={chip.name} className="min-w-0 flex-1 truncate">
              {chip.name}
            </span>
            {chip.signedOut ? (
              <span className="shrink-0 text-caption text-fg-muted">Signed out</span>
            ) : (
              chip.left != null && (
                <span
                  className={cx(
                    "shrink-0 text-caption tabular",
                    chip.left < 20 ? "text-warning" : "text-fg-faint",
                  )}
                >
                  {chip.left}% left
                </span>
              )
            )}
            {choosable && (
              <Check
                size={13}
                strokeWidth={2.5}
                className={cx("shrink-0 text-accent", !chip.selected && "invisible")}
              />
            )}
          </>
        );
        if (!choosable)
          return (
            <div
              key={chip.id ?? chip.name}
              data-menu-static
              className="flex min-h-7 items-center gap-2 rounded-menu-item px-2 py-1 text-body"
            >
              {row}
            </div>
          );
        return (
          <CardMenuItem
            key={chip.id ?? chip.name}
            role="menuitemradio"
            aria-checked={chip.selected}
            aria-label={chip.signedOut ? `${chip.name} (not signed in)` : undefined}
            disabled={!pressable}
            onSelect={() => {
              if (chip.id !== undefined) onPickAccount(chip.id);
            }}
            className={cx(
              "disabled:cursor-default",
              chip.signedOut
                ? "text-fg-muted disabled:opacity-100"
                : !pressable && !chip.selected && "opacity-40",
              chip.gone && "italic",
            )}
          >
            {row}
          </CardMenuItem>
        );
      })}
    </>
  );
}

export function AccountPickerBody({
  accounts,
  accountsDisabled,
  onPickAccount,
}: {
  accounts: AccountChip[];
  accountsDisabled: boolean;
  onPickAccount: (id: string | null) => void;
}) {
  return (
    <div
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        menuKeys(event);
      }}
      style={{ minWidth: 196, maxWidth: "min(264px, calc(100vw - 32px))" }}
      className="scroll-stable min-h-0 flex-1 overscroll-contain p-2"
    >
      <AccountRows accounts={accounts} accountsDisabled={accountsDisabled} onPickAccount={onPickAccount} />
    </div>
  );
}

export function EffortPickerBody({
  model,
  levels,
  effort,
  effortReason,
  effortIsRequested,
  fast,
  fastOn,
  onEffort,
  onPreviewEffort,
  onFast,
}: {
  model: string;
  levels: string[];
  effort?: string | null;
  effortReason?: string;
  effortIsRequested: boolean;
  fast: boolean;
  fastOn: boolean;
  onEffort: (effort: string) => Promise<void>;
  onPreviewEffort?: (effort: string | null) => void;
  onFast: (on: boolean) => void;
}) {
  const showLevels = !effortReason && levels.length > 0;
  const empty = !showLevels && !effortReason && !fast;
  return (
    <div
      role="group"
      aria-label={`Effort for ${model}`}
      data-traits=""
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.target instanceof HTMLElement && event.target.getAttribute("role") === "slider") return;
        menuKeys(event);
      }}
      style={{
        width: showLevels ? "min(244px, calc(100vw - 32px))" : undefined,
        minWidth: 184,
      }}
      className="scroll-stable min-h-0 flex-1 overscroll-contain p-2"
    >
      {effortReason && (
        <>
          <div className={menuLabel}>{effortIsRequested ? "Requested effort" : "Effort"}</div>
          <p data-menu-static className="flex items-start gap-1.5 px-2 pb-1 text-caption text-fg-faint">
            <Lock size={10} className="mt-[2px] shrink-0" />
            <span>{effortReason}</span>
          </p>
        </>
      )}
      {showLevels && (
        <EffortSlider levels={levels} effort={effort} onEffort={onEffort} onPreview={onPreviewEffort} />
      )}
      {showLevels && effortIsRequested && (
        <p data-menu-static className="px-2 pb-1 text-caption text-fg-faint">
          Model and provider decide which levels apply.
        </p>
      )}
      {fast && (
        <>
          {(showLevels || effortReason) && <div className={menuSeparator} />}
          <div data-menu-static className="flex min-h-7 items-center gap-2 px-2 py-1 text-body">
            <Zap
              size={13}
              className={cx("shrink-0", fastOn ? "text-accent" : "text-fg-muted")}
              fill={fastOn ? "currentColor" : "none"}
            />
            <span className="min-w-0 flex-1 truncate">Fast mode</span>
            <Switch checked={fastOn} onChange={onFast} label="Fast mode" />
          </div>
        </>
      )}
      {empty && (
        <p data-menu-static className="px-2 py-1.5 text-caption text-fg-faint">
          Nothing to set for this model.
        </p>
      )}
    </div>
  );
}

type ModelPick = (group: ModelGroup, value: string, preview: boolean, account?: AccountChip) => void;

interface PickerRow {
  account?: AccountChip;
  group: ModelGroup;
  model: { value: string; name: string; description?: string };
  section: string;
  sectionHarnessId?: string;
  showHarnessBadge: boolean;
}

function ModelPanel({
  groups,
  current,
  onPick,
  fieldRef,
  maxHeight = CARD_MAX,
  onRefresh,
  refreshing = false,
  onAddModel,
  onAddHarness,
}: {
  groups: ModelGroup[];
  current?: string | null;
  onPick: ModelPick;
  fieldRef: RefObject<HTMLInputElement | null>;
  maxHeight?: string;
  onRefresh?: () => void;
  refreshing?: boolean;
  onAddModel?: () => void;
  onAddHarness?: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [recents, setRecents] = useState(() => readModelHistory("recents"));
  const choose = ({ group, model, account }: PickerRow, preview: boolean) => {
    if (rowBlocked(group, account)) return;
    const value = model.value;
    const next = rememberModel(recents, { harness: group.harness.id, model: value });
    writeModelHistory("recents", next);
    setRecents(next);
    onPick(group, value, preview, account);
  };
  const [picked, setPicked] = useState<{
    harness: string;
    model: string;
    account?: AccountChip["id"];
  } | null>(null);
  const field = fieldRef;
  const scroller = useRef<HTMLDivElement>(null);
  const [keyboard, setKeyboard] = useState(false);
  const scrollOnActive = useRef(false);
  const searching = !!filter.trim();
  const rows = useMemo<PickerRow[]>(() => {
    if (searching) {
      return filterModelRows(groups, "", filter).map((row) => ({
        ...row,
        section: "",
        showHarnessBadge: true,
      }));
    }
    const latest = recentModels(recents, []).flatMap((choice) => {
      const group = groups.find((g) => g.harness.id === choice.harness);
      const model = group?.models.find((m) => m.value === choice.model);
      return group && model ? [{ group, model, section: "Latest", showHarnessBadge: false }] : [];
    });
    const duplicates = repeatedModelNames(latest.map((r) => r.model));
    for (const r of latest) r.showHarnessBadge = duplicates.has(modelDisplayName(r.model).toLowerCase());
    const pinned = new Set(
      latest.map((r) => modelKey({ harness: r.group.harness.id, model: r.model.value })),
    );
    const rest: PickerRow[] = [];
    for (const group of groups) {
      if (group.blocked && !group.models.length) continue;
      for (const model of group.models) {
        if (pinned.has(modelKey({ harness: group.harness.id, model: model.value }))) continue;
        rest.push({
          group,
          model,
          section: group.harness.name,
          sectionHarnessId: group.harness.id,
          showHarnessBadge: false,
        });
      }
    }
    return [...latest, ...rest];
  }, [groups, filter, searching, recents]);
  const shared = useMemo(
    () => new Map(groups.map((group) => [group.harness.id, repeatedModelNames(group.models)])),
    [groups],
  );
  const marker =
    picked ??
    (!searching && current
      ? { harness: groups[0]?.harness.id ?? "", model: current, account: undefined }
      : null);
  const found = marker
    ? rows.findIndex(
        (r) =>
          r.group.harness.id === marker.harness &&
          r.model.value === marker.model &&
          r.account?.id === marker.account,
      )
    : -1;
  const active = Math.max(found, 0);
  const row = rows[active];
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus search field once on open
  useEffect(() => {
    field.current?.focus();
  }, []);
  useEffect(() => {
    if (!scrollOnActive.current) return;
    scrollOnActive.current = false;
    scroller.current?.querySelector(`[id="model-row-${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const highlight = (at: number, scroll = false) => {
    const next = rows[at];
    if (!next) return;
    setKeyboard(scroll);
    scrollOnActive.current = scroll;
    setPicked({ harness: next.group.harness.id, model: next.model.value, account: next.account?.id });
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" style={{ maxHeight }}>
      <div className="flex items-center gap-1 px-2 pt-2 pb-1">
        <MenuSearchField
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              highlight(movePickerIndex(active, e.key === "ArrowDown" ? 1 : -1, rows.length), true);
            } else if (e.key === "Enter") {
              if (row) {
                e.preventDefault();
                choose(row, e.shiftKey);
              }
            }
          }}
          onBlur={() => setKeyboard(false)}
          value={filter}
          onChange={(value) => {
            setPicked(null);
            setFilter(value);
          }}
          placeholder="Search models, harnesses, accounts"
          label="Search models"
          inputRef={field}
          controls="model-list"
          activeDescendant={rows[active] ? `model-row-${active}` : undefined}
          className="flex-1"
        />
        {onAddModel && (
          <Tooltip label="Add model">
            <button
              type="button"
              aria-label="Add model"
              onClick={onAddModel}
              className="flex size-7 shrink-0 rc-icon-button"
            >
              <Plus size={14} />
            </button>
          </Tooltip>
        )}
        {onRefresh && (
          <Tooltip label={refreshing ? "Refreshing models…" : "Refresh models"}>
            <button
              type="button"
              aria-label="Refresh models"
              aria-busy={refreshing}
              aria-disabled={refreshing}
              onClick={refreshing ? undefined : onRefresh}
              className="flex size-7 shrink-0 rc-icon-button aria-disabled:cursor-default"
            >
              <RefreshCw size={13} className={cx(refreshing && "animate-spin")} />
            </button>
          </Tooltip>
        )}
        {onAddHarness && (
          <Tooltip label="Manage harnesses">
            <button
              type="button"
              aria-label="Manage harnesses"
              onClick={onAddHarness}
              className="flex size-7 shrink-0 rc-icon-button"
            >
              <Settings2 size={14} />
            </button>
          </Tooltip>
        )}
      </div>
      <div
        ref={scroller}
        id="model-list"
        role="listbox"
        aria-label="Models"
        className={cx(
          "scroll-stable min-h-0 min-w-0 flex-1 overscroll-contain px-2 py-1",
          rows.length > 6 ? "fade-bottom [--rc-fade:16px] pb-3" : "pb-2",
        )}
      >
        {rows.map((item, i) => {
          const name = modelDisplayName(item.model);
          const iconHarness = modelIconHarness(item.model.value);
          const providerName = shared.get(item.group.harness.id)?.has(name.toLowerCase())
            ? modelProviderOf(item.model.value)
            : null;
          const selected =
            item.group.harness.id === groups[0]?.harness.id &&
            item.model.value === current &&
            (!item.account || item.account.selected);
          const blocked = rowBlocked(item.group, item.account);
          const accountName = item.account?.name ?? (searching ? item.group.accountName : undefined);
          const showSection = item.section && item.section !== rows[i - 1]?.section;
          return (
            <div
              role="presentation"
              key={`${item.section}:${item.group.harness.id}:${item.model.value}:${item.account?.id ?? ""}`}
            >
              {showSection && (
                <div
                  role="presentation"
                  className={cx(menuLabel, "flex items-center gap-1.5", i > 0 && "mt-1")}
                >
                  {item.sectionHarnessId && (
                    <HarnessIcon id={item.sectionHarnessId} name={item.section} size={12} />
                  )}
                  <span>{item.section}</span>
                </div>
              )}
              <div
                id={`model-row-${i}`}
                role="option"
                tabIndex={-1}
                aria-selected={selected}
                aria-disabled={!!blocked}
                onMouseMove={() => {
                  if (keyboard || i !== active) highlight(i);
                }}
                onClick={(event) => {
                  choose(item, event.shiftKey);
                }}
                className={cx(
                  "flex min-h-8 cursor-pointer items-center gap-2 rounded-menu-item px-2 py-1",
                  i === active && "bg-accent/12",
                  i === active && keyboard && "shadow-[inset_3px_0_currentColor]",
                  blocked && "cursor-default text-fg-muted",
                )}
              >
                <HarnessIcon
                  id={iconHarness ?? item.group.harness.id}
                  name={iconHarness ? undefined : item.group.harness.name}
                  size={16}
                />
                <div className="min-w-0 flex-1">
                  <div className={cx("truncate text-body", selected && "font-semibold")}>{name}</div>
                  {(providerName || item.showHarnessBadge || accountName || blocked) && (
                    <div className="text-caption text-fg-muted wrap-anywhere">
                      {[item.showHarnessBadge && item.group.harness.name, accountName, providerName, blocked]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  )}
                </div>
                <Check
                  size={13}
                  strokeWidth={2.5}
                  aria-hidden
                  className={cx("shrink-0 text-accent", !selected && "invisible")}
                />
              </div>
            </div>
          );
        })}
        {!rows.length &&
          (searching ? (
            <div role="presentation" className="px-3 py-6 text-center">
              <p className="text-callout text-fg">No models match “{filter.trim()}”</p>
              <p className="mt-1 text-caption text-fg-faint">Try a model, harness, or account name.</p>
              <div className="mt-2 flex items-center justify-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setFilter("");
                    field.current?.focus();
                  }}
                  className="rounded-full px-2 py-1 text-callout text-accent hover:bg-fill focus-visible:bg-fill"
                >
                  Clear search
                </button>
                {onAddHarness && (
                  <button
                    type="button"
                    onClick={onAddHarness}
                    className="rounded-full px-2 py-1 text-callout text-fg-muted hover:bg-fill hover:text-fg focus-visible:bg-fill"
                  >
                    Manage harnesses
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div role="presentation" className="px-2 py-3 text-center text-callout text-fg-muted">
              No models listed
            </div>
          ))}
      </div>
    </div>
  );
}

export function movePickerIndex(index: number, delta: number, count: number): number {
  return Math.min(Math.max(index + delta, 0), Math.max(count - 1, 0));
}

function rowBlocked(group: ModelGroup, account?: AccountChip) {
  if (group.blocked) return group.blocked;
  if (account?.signedOut) return "Signed out";
  if (account && !account.selected && group.accountsLocked) return "Stop the turn to switch accounts";
}

export function filterModelRows(groups: ModelGroup[], provider: string, filter: string) {
  const query = filter.trim().toLowerCase();
  const accountRows = query
    ? groups.flatMap((group) =>
        (group.accounts ?? []).flatMap((account) => {
          const matches = [account.name, account.id].some((alias) => alias?.toLowerCase().startsWith(query));
          return matches ? group.models.map((model) => ({ group, model, account })) : [];
        }),
      )
    : [];
  const modelRows = groups.flatMap((group) => {
    if (!query && provider && group.harness.id !== provider) return [];
    const harnessMatch = [group.harness.id, group.harness.name].some((alias) =>
      alias.toLowerCase().includes(query),
    );
    const models =
      !query || harnessMatch
        ? group.models
        : matchModels(
            query,
            group.models.map((model) => ({ name: modelDisplayName(model), id: model.value, model })),
          ).shown.map(({ model }) => model);
    return models.map((model) => ({ group, model, account: undefined }));
  });
  return [...accountRows, ...modelRows];
}

export function ModelPickerBody({
  cardMax,
  providerId,
  groups,
  model,
  pickModel,
  field,
  refreshModels,
  refreshing,
  modelReason,
  onAddModel,
  onAddHarness,
}: {
  cardMax: string;
  providerId: string;
  groups: ModelGroup[];
  model?: string | null;
  pickModel: ModelPick;
  field: RefObject<HTMLInputElement | null>;
  refreshModels?: () => void;
  refreshing: boolean;
  modelReason?: string;
  onAddModel?: () => void;
  onAddHarness?: () => void;
}) {
  return (
    <div
      style={{ maxHeight: cardMax, width: "min(280px, calc(100vw - 32px))" }}
      className="flex min-h-0 max-w-full flex-col overflow-hidden"
    >
      <ModelPanel
        key={providerId}
        groups={groups}
        current={model}
        onPick={pickModel}
        fieldRef={field}
        maxHeight={cardMax}
        onRefresh={refreshModels}
        refreshing={refreshing}
        onAddModel={onAddModel}
        onAddHarness={onAddHarness}
      />
      {modelReason && (
        <p className="rule-t [--rc-rule-inset:0.75rem] flex shrink-0 items-start gap-1.5 px-3 py-2 text-caption text-fg-faint">
          <Lock size={10} className="mt-[2px] shrink-0" />
          <span>{modelReason}</span>
        </p>
      )}
    </div>
  );
}
export { previewSwitch } from "./HandoffPreview";
