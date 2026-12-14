import * as m from "motion/react-m";
import { type PointerEvent, type RefObject, useEffect, useMemo, useRef, useState } from "react";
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
import { Check, Lock, Plus, RefreshCw, UserRound, Zap } from "./icons";
import {
  type AccountChip,
  CARD_MAX,
  type ModelGroup,
  modelDisplayName,
  modelProviderOf,
  repeatedModelNames,
} from "./ModelPicker";
import { MotionRoot, SPRING_SNAPPY } from "./motion";
import { cx, MenuSearchField, menuLabel, menuSeparator, Tooltip } from "./primitives";

function chipPressable(chip: AccountChip, disabled: boolean): boolean {
  return !disabled && !chip.gone && !chip.signedOut;
}

function EffortSlider({
  levels,
  effort,
  fast,
  fastOn,
  onEffort,
  onPreview,
  onFast,
}: {
  levels: string[];
  effort?: string | null;
  fast: boolean;
  fastOn: boolean;
  onEffort: (effort: string) => void;
  onPreview?: (effort: string | null) => void;
  onFast: (on: boolean) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const currentIdx = Math.max(0, effort ? levels.indexOf(effort) : 0);
  const [dragFraction, setDragFraction] = useState<number | null>(null);
  const lastStep = useRef(currentIdx);
  const activePointer = useRef<number | null>(null);
  const maxIdx = Math.max(1, levels.length - 1);
  const activeIdx = dragFraction !== null ? Math.round(dragFraction * maxIdx) : currentIdx;
  const fraction = dragFraction ?? (levels.length > 1 ? currentIdx / maxIdx : 0.5);
  const activeLevel = levels[activeIdx] ?? levels[0] ?? "";
  const dragging = dragFraction !== null;

  useEffect(() => {
    track.current?.focus({ preventScroll: true });
    return () => onPreview?.(null);
  }, [onPreview]);

  const fractionFromEvent = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const usable = Math.max(1, rect.width - 28);
    return Math.min(1, Math.max(0, (event.clientX - rect.left - 14) / usable));
  };

  const commitStep = (idx: number) => {
    const next = levels[idx];
    if (next && next !== effort) {
      onEffort(next);
    }
  };

  const transition = dragging ? { duration: 0 } : SPRING_SNAPPY;

  return (
    <MotionRoot>
      <div className="px-2 pt-1.5 pb-2">
        <div className="mb-3 flex items-center justify-between gap-2">
          {fast ? (
            <Tooltip label={fastOn ? "Fast mode: on" : "Fast mode: off"}>
              <button
                type="button"
                aria-label="Fast mode"
                aria-pressed={fastOn}
                onClick={() => onFast(!fastOn)}
                className={cx(
                  "flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-fill",
                  fastOn ? "text-accent" : "text-fg-muted hover:text-fg",
                )}
              >
                <Zap size={14} fill={fastOn ? "currentColor" : "none"} />
              </button>
            </Tooltip>
          ) : (
            <span className="text-caption text-fg-faint">Effort</span>
          )}
          <span className="min-w-0 truncate font-medium text-callout text-fg">
            {effortLabel(activeLevel)}
          </span>
          {fast && <span className="w-6 shrink-0" aria-hidden />}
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
            if (event.button !== 0) return;
            activePointer.current = event.pointerId;
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {}
            const f = fractionFromEvent(event);
            const step = Math.round(f * maxIdx);
            lastStep.current = step;
            setDragFraction(f);
            onPreview?.(levels[step] ?? null);
          }}
          onPointerMove={(event) => {
            if (activePointer.current !== event.pointerId) return;
            const f = fractionFromEvent(event);
            const step = Math.round(f * maxIdx);
            if (step !== lastStep.current) {
              lastStep.current = step;
              onPreview?.(levels[step] ?? null);
            }
            setDragFraction(f);
          }}
          onPointerUp={(event) => {
            if (activePointer.current !== event.pointerId) return;
            activePointer.current = null;
            const f = fractionFromEvent(event);
            const step = Math.round(f * maxIdx);
            try {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
            } catch {}
            setDragFraction(null);
            onPreview?.(null);
            commitStep(step);
          }}
          onPointerCancel={(event) => {
            if (activePointer.current !== event.pointerId) return;
            activePointer.current = null;
            setDragFraction(null);
            onPreview?.(null);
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
            <m.div
              initial={false}
              animate={{ width: `calc(${fraction * 100}% + ${(1 - fraction) * 28}px)` }}
              transition={transition}
              className="pointer-events-none absolute inset-y-0 left-0 rounded-full bg-accent"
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
          <m.div
            initial={false}
            animate={{
              left: `calc(${fraction * 100}% - ${fraction * 28}px)`,
              scale: dragging ? 1.06 : 1,
            }}
            transition={transition}
            className="pointer-events-none absolute top-0 size-7 rounded-full border border-separator bg-fg"
          />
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
              <span className="shrink-0 text-caption text-fg-faint">Signed out</span>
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
              className="flex min-h-7 items-center gap-2 rounded-xs px-2 py-1 text-body"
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
            style={{ borderRadius: "var(--radius-xs)" }}
            className={cx(
              "disabled:cursor-default",
              !pressable && !chip.selected && "opacity-40",
              chip.signedOut && "text-fg-faint",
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

export function EffortPickerBody({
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
  onPreviewEffort,
  onFast,
  onPickAccount,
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
  onPreviewEffort?: (effort: string | null) => void;
  onFast: (on: boolean) => void;
  onPickAccount: (id: string | null) => void;
}) {
  const showLevels = !effortReason && levels.length > 0;
  const empty = !showLevels && !effortReason && !fast && accounts.length === 0;
  return (
    <div
      role="group"
      aria-label={`Effort and account for ${model}`}
      data-traits=""
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.target instanceof HTMLElement && event.target.getAttribute("role") === "slider") return;
        menuKeys(event);
      }}
      style={{ width: showLevels ? "min(244px, calc(100vw - 32px))" : undefined, minWidth: 184 }}
      className="scroll-stable min-h-0 flex-1 overscroll-contain p-1.5"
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
        <EffortSlider
          levels={levels}
          effort={effort}
          fast={fast}
          fastOn={fastOn}
          onEffort={onEffort}
          onPreview={onPreviewEffort}
          onFast={onFast}
        />
      )}
      {showLevels && effortIsRequested && (
        <p data-menu-static className="px-2 pb-1 text-caption text-fg-faint">
          Model and provider decide which levels apply.
        </p>
      )}
      {!showLevels && fast && (
        <CardMenuItem
          role="menuitemcheckbox"
          aria-checked={fastOn}
          close={false}
          onSelect={() => onFast(!fastOn)}
          style={{ borderRadius: "var(--radius-xs)" }}
        >
          <Zap
            size={13}
            className={cx("shrink-0", fastOn ? "text-accent" : "text-fg-muted")}
            fill={fastOn ? "currentColor" : "none"}
          />
          <span className="min-w-0 flex-1 truncate">Fast mode</span>
          <Check size={13} strokeWidth={2.5} className={cx("shrink-0 text-accent", !fastOn && "invisible")} />
        </CardMenuItem>
      )}
      {accounts.length > 0 && (
        <>
          {(showLevels || effortReason || fast) && <div className={menuSeparator} />}
          <AccountRows
            accounts={accounts}
            accountsDisabled={accountsDisabled}
            onPickAccount={onPickAccount}
          />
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

interface PickerRow {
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
  accounts = [],
  accountsDisabled = false,
  onPickAccount,
  onAddHarness,
}: {
  groups: ModelGroup[];
  current?: string | null;
  onPick: (group: ModelGroup, value: string) => void;
  fieldRef: RefObject<HTMLInputElement | null>;
  maxHeight?: string;
  onRefresh?: () => void;
  refreshing?: boolean;
  accounts?: AccountChip[];
  accountsDisabled?: boolean;
  onPickAccount?: (id: string | null) => void;
  onAddHarness?: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [recents, setRecents] = useState(() => readModelHistory("recents"));
  const choose = (group: ModelGroup, value: string) => {
    const next = rememberModel(recents, { harness: group.harness.id, model: value });
    writeModelHistory("recents", next);
    setRecents(next);
    onPick(group, value);
  };
  const [picked, setPicked] = useState<{ harness: string; model: string } | null>(null);
  const field = fieldRef;
  const scroller = useRef<HTMLDivElement>(null);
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
  const marker = picked ?? (current ? { harness: groups[0]?.harness.id ?? "", model: current } : null);
  const found = marker
    ? rows.findIndex((r) => r.group.harness.id === marker.harness && r.model.value === marker.model)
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
    scrollOnActive.current = scroll;
    setPicked({ harness: next.group.harness.id, model: next.model.value });
  };
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      style={{ maxHeight }}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          highlight(movePickerIndex(active, e.key === "ArrowDown" ? 1 : -1, rows.length), true);
        } else if (e.key === "Enter") {
          if (row && !row.group.blocked) {
            e.preventDefault();
            choose(row.group, row.model.value);
          }
        }
      }}
    >
      <div className="flex items-center gap-1 p-1.5 pb-1">
        <MenuSearchField
          value={filter}
          onChange={setFilter}
          placeholder="Search models"
          label="Search models"
          inputRef={field}
          controls="model-list"
          activeDescendant={rows[active] ? `model-row-${active}` : undefined}
          className="flex-1"
        />
        {onRefresh && (
          <Tooltip label={refreshing ? "Refreshing models…" : "Refresh models"}>
            <button
              type="button"
              aria-label="Refresh models"
              aria-busy={refreshing}
              aria-disabled={refreshing}
              onClick={refreshing ? undefined : onRefresh}
              className="flex size-7 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg aria-disabled:cursor-default"
            >
              <RefreshCw size={13} className={cx(refreshing && "animate-spin")} />
            </button>
          </Tooltip>
        )}
      </div>
      <div
        ref={scroller}
        id="model-list"
        role="listbox"
        aria-label="Models"
        className="scroll-stable min-h-0 min-w-0 flex-1 overscroll-contain p-1"
      >
        {rows.map((item, i) => {
          const name = modelDisplayName(item.model);
          const iconHarness = modelIconHarness(item.model.value);
          const providerName = shared.get(item.group.harness.id)?.has(name.toLowerCase())
            ? modelProviderOf(item.model.value)
            : null;
          const selected = item.group.harness.id === groups[0]?.harness.id && item.model.value === current;
          const showSection = item.section && item.section !== rows[i - 1]?.section;
          return (
            <div role="presentation" key={`${item.section}:${item.group.harness.id}:${item.model.value}`}>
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
                aria-disabled={!!item.group.blocked}
                onMouseEnter={() => highlight(i)}
                onClick={() => {
                  if (item.group.blocked) return;
                  choose(item.group, item.model.value);
                }}
                className={cx(
                  "flex min-h-7 cursor-pointer items-center gap-2 rounded-xs px-2 py-1",
                  i === active && "bg-fill",
                  item.group.blocked && "opacity-45",
                )}
              >
                <HarnessIcon
                  id={iconHarness ?? item.group.harness.id}
                  name={iconHarness ? undefined : item.group.harness.name}
                  size={14}
                />
                <Tooltip label={providerName ? `${name} · ${providerName}` : undefined}>
                  <span className={cx("min-w-0 flex-1 truncate text-body", selected && "font-medium")}>
                    {name}
                  </span>
                </Tooltip>
                {item.showHarnessBadge && (
                  <span className="shrink-0 text-caption text-fg-faint">{item.group.harness.name}</span>
                )}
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
              <p className="mt-1 text-caption text-fg-faint">Search every harness, by name or provider.</p>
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
                    Add harness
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
      {accounts.length > 1 && onPickAccount && (
        <div className="rule-t [--rc-rule-inset:0.5rem] shrink-0 p-1">
          <AccountRows
            accounts={accounts}
            accountsDisabled={accountsDisabled}
            onPickAccount={onPickAccount}
          />
        </div>
      )}
      {onAddHarness && (
        <div className="rule-t [--rc-rule-inset:0.5rem] shrink-0 p-1">
          <button
            type="button"
            onClick={onAddHarness}
            className="flex min-h-7 w-full items-center gap-2 rounded-xs px-2 py-1 text-left text-callout text-fg-muted hover:bg-fill hover:text-fg focus-visible:bg-fill focus-visible:text-fg"
          >
            <Plus size={13} className="shrink-0" />
            <span>Add harness</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function movePickerIndex(index: number, delta: number, count: number): number {
  return Math.min(Math.max(index + delta, 0), Math.max(count - 1, 0));
}

export function filterModelRows(groups: ModelGroup[], provider: string, filter: string) {
  const searching = !!filter.trim();
  return groups.flatMap((group) =>
    searching || !provider || group.harness.id === provider
      ? (searching
          ? matchModels(
              filter,
              group.models.map((model) => ({ name: modelDisplayName(model), id: model.value, model })),
            ).shown.map(({ model }) => model)
          : group.models
        ).map((model) => ({ group, model }))
      : [],
  );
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
  accounts,
  accountsDisabled,
  onPickAccount,
  onAddHarness,
}: {
  cardMax: string;
  providerId: string;
  groups: ModelGroup[];
  model?: string | null;
  pickModel: (group: ModelGroup, value: string) => void;
  field: RefObject<HTMLInputElement | null>;
  refreshModels?: () => void;
  refreshing: boolean;
  modelReason?: string;
  accounts?: AccountChip[];
  accountsDisabled?: boolean;
  onPickAccount?: (id: string | null) => void;
  onAddHarness?: () => void;
}) {
  return (
    <div
      style={{ maxHeight: cardMax, width: "min(296px, calc(100vw - 32px))" }}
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
        accounts={accounts}
        accountsDisabled={accountsDisabled}
        onPickAccount={onPickAccount}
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
