import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { effortLabel } from "../acp/types";
import { FIELD_FADE, fieldFade } from "../lib/fade";
import { hapticEvent } from "../lib/haptics";
import {
  modelKey,
  readModelHistory,
  recentModels,
  rememberModel,
  toggleFavourite,
  writeModelHistory,
} from "../lib/modelHistory";
import { modelIconHarness } from "../lib/modelNames";
import { matchModels } from "../lib/modelSearch";
import { shortcutFor } from "../state/store";
import { CardMenuItem, menuKeys } from "./cardPopover";
import { HarnessIcon } from "./HarnessIcon";
import { Check, Lock, Plus, RefreshCw, Star, UserRound, Zap } from "./icons";
import {
  type AccountChip,
  CARD_MAX,
  type ModelGroup,
  modelDisplayName,
  modelProviderOf,
  panelHeight,
  repeatedModelNames,
} from "./ModelPicker";
import { cx, MenuSearchField, menuLabel, menuSeparator, Switch, Tooltip } from "./primitives";

function chipPressable(chip: AccountChip, disabled: boolean): boolean {
  return !disabled && !chip.gone && !chip.signedOut;
}

/**
 * The card's right column: the current model's effort levels from lowest to highest with the
 * Fast mode when the model has it, and the harness's logins with what is
 * left of each one's plan. It sits beside the model list, so the model, its effort and its account
 * are chosen in one card with no step between them. A harness without an effort control says why in
 * the levels' place. ↑↓ walk its rows, ← returns to the search, and a printed character goes back to
 * the search to filter (the card's `onKeyDown`).
 */
function TraitsColumn({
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
  onSearch,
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
  /** Hands the keyboard back to the model search. */
  onSearch: () => void;
  /** Set while a model was just picked: focus follows the checked level as it settles. */
  focusAsk: RefObject<boolean>;
  /** Changes with every model pick, so picking the model already run asks again. */
  askTick: number;
}) {
  const column = useRef<HTMLDivElement>(null);
  const showLevels = !effortReason && levels.length > 0;
  const choosable = accounts.length > 1;
  const empty = !showLevels && !effortReason && !fast && accounts.length === 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus column when model, effort or askTick updates
  useEffect(() => {
    if (!focusAsk.current) return;
    const root = column.current;
    const row =
      root?.querySelector<HTMLElement>("[data-menu-row][aria-checked='true']:not([disabled])") ??
      root?.querySelector<HTMLElement>("[data-menu-row]:not([disabled])");
    row?.focus({ preventScroll: true });
  }, [model, effort, askTick]);
  return (
    <div
      ref={column}
      role="group"
      aria-label={`Effort and account for ${model}`}
      data-traits=""
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          onSearch();
        } else if (event.key.length === 1 && event.key !== " ") {
          onSearch();
        } else menuKeys(event);
      }}
      className="my-1.5 me-1.5 ms-1 flex w-[236px] shrink-0 flex-col rounded-lg bg-fill-subtle max-sm:w-[160px]"
    >
      <div className="scroll-stable min-h-0 flex-1 overscroll-contain p-3">
        {(showLevels || effortReason) && (
          <div className={cx(menuLabel, "flex items-baseline gap-1.5")}>
            <span>{effortIsRequested ? "Requested effort" : "Effort"}</span>
            <span className="min-w-0 truncate text-fg-muted">{model}</span>
          </div>
        )}
        {effortReason && (
          <p data-menu-static className="flex items-start gap-1.5 px-2 pb-1 text-caption text-fg-faint">
            <Lock size={10} className="mt-[2px] shrink-0" />
            <span>{effortReason}</span>
          </p>
        )}
        {showLevels && effortIsRequested && (
          <p data-menu-static className="px-2 pb-1 text-caption text-fg-muted">
            Your model and provider determine which levels apply. Some models still think with Off selected.
          </p>
        )}
        {showLevels &&
          levels.map((level) => (
            <CardMenuItem
              key={level}
              role="menuitemradio"
              aria-checked={level === effort}
              close={false}
              onSelect={() => {
                if (level !== effort) hapticEvent("step");
                onEffort(level);
              }}
            >
              <span className="min-w-0 flex-1 truncate">{effortLabel(level)}</span>
              <Check
                size={13}
                strokeWidth={2.5}
                className={cx("shrink-0 text-accent", level !== effort && "invisible")}
              />
            </CardMenuItem>
          ))}
        {fast && (
          <div data-menu-static className="flex min-h-7 items-center gap-2 px-2 py-1 text-body">
            <Zap size={13} className="shrink-0 text-fg-muted" />
            <span className="min-w-0 flex-1 truncate">Fast mode</span>
            <Switch checked={fastOn} onChange={onFast} label="Fast mode" />
          </div>
        )}
        {accounts.length > 0 && (
          <>
            {(showLevels || effortReason || fast) && <div className={menuSeparator} />}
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
                    className="flex min-h-7 items-center gap-2 px-2 py-1 text-body"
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
                  close={false}
                  disabled={!pressable}
                  onSelect={() => {
                    if (chip.id !== undefined) {
                      if (!chip.selected) hapticEvent("pick");
                      onPickAccount(chip.id);
                    }
                  }}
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
        )}
        {empty && (
          <p data-menu-static className="px-2 py-1.5 text-caption text-fg-faint">
            Nothing to set for this model.
          </p>
        )}
      </div>
    </div>
  );
}

export function updateRailFade(
  list: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight" | "style">,
) {
  const fade = fieldFade(list.scrollTop, list.scrollHeight, list.clientHeight);
  list.style.setProperty("--rc-fade-top", fade === "top" || fade === "both" ? `${FIELD_FADE}px` : "0px");
  list.style.setProperty(
    "--rc-fade-bottom",
    fade === "bottom" || fade === "both" ? `${FIELD_FADE}px` : "0px",
  );
}

export function focusHarness(button?: Pick<HTMLButtonElement, "focus" | "scrollIntoView">) {
  button?.focus({ preventScroll: true });
  button?.scrollIntoView({ block: "nearest" });
}

/**
 * The card: a rail of harness icons (each names its harness on hover, the browsed one filled and
 * marked) and beside it a search that opens focused over that harness's models, the current model
 * checked; typing searches every harness. ↑↓ move the highlight (the current model until the user
 * moves), ⏎ picks it, ← at the start of the search moves to the rail, where ↑↓ move between
 * harnesses and → returns to the search; → at the end of the search moves to the effort column.
 */
function ModelPanel({
  groups,
  current,
  onPick,
  onColumn,
  keepFocus,
  onSearchFocus,
  fieldRef,
  maxHeight = CARD_MAX,
  onRefresh,
  refreshing = false,
  onAddHarness,
}: {
  groups: ModelGroup[];
  current?: string | null;
  onPick: (group: ModelGroup, value: string) => void;
  /** Moves the keyboard to the effort column; absent when the card has none. */
  onColumn?: () => void;
  /** A model was just picked: the card's focus is in the effort column and stays there. */
  keepFocus: RefObject<boolean>;
  /** The search took the keyboard: nothing is waiting for the effort column any more. */
  onSearchFocus: () => void;
  /** The search field, so the effort column can hand the keyboard back to it. */
  fieldRef: RefObject<HTMLInputElement | null>;
  /** The card's ceiling: less the note under it when the list has one. */
  maxHeight?: string;
  /** Lists every harness's models again, past the engine's model cache. */
  onRefresh?: () => void;
  /** A Refresh models runs. */
  refreshing?: boolean;
  /** Opens Settings › Harnesses to connect another harness. */
  onAddHarness?: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [favourites, setFavourites] = useState(() => readModelHistory("favourites"));
  const [recents, setRecents] = useState(() => readModelHistory("recents"));
  const toggleStar = (harness: string, model: string) => {
    const next = toggleFavourite(favourites, { harness, model });
    writeModelHistory("favourites", next);
    setFavourites(next);
  };
  const choose = (group: ModelGroup, value: string) => {
    const next = rememberModel(recents, { harness: group.harness.id, model: value });
    writeModelHistory("recents", next);
    setRecents(next);
    onPick(group, value);
  };
  const [browsed, setBrowsed] = useState<string | null>(null);
  const [picked, setPicked] = useState<{ harness: string; model: string } | null>(null);
  const field = fieldRef;
  const scroller = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const railList = useRef<HTMLDivElement>(null);
  const count = groups.length;
  useLayoutEffect(() => {
    const list = railList.current;
    if (!list || !count) return;
    const observer = new ResizeObserver(() => updateRailFade(list));
    observer.observe(list);
    updateRailFade(list);
    return () => observer.disconnect();
  }, [count]);
  const searching = !!filter.trim();
  const provider = groups.some((g) => g.harness.id === browsed)
    ? (browsed as string)
    : (groups[0]?.harness.id ?? "");
  const rows = useMemo(() => {
    const normal = filterModelRows(groups, provider, filter);
    if (searching) return normal.map((row) => ({ ...row, section: "" }));
    const saved = (choices: typeof favourites, section: string) =>
      choices.flatMap((choice) => {
        const group = groups.find((g) => g.harness.id === choice.harness);
        const model = group?.models.find((m) => m.value === choice.model);
        return group && model ? [{ group, model, section }] : [];
      });
    const pinned = new Set([...favourites, ...recentModels(recents, favourites)].map(modelKey));
    return [
      ...saved(favourites, "Favourites"),
      ...saved(recentModels(recents, favourites), "Recent"),
      ...normal
        .filter((row) => !pinned.has(modelKey({ harness: row.group.harness.id, model: row.model.value })))
        .map((row) => ({
          ...row,
          section: groups.find((g) => g.harness.id === provider)?.harness.name ?? "Models",
        })),
    ];
  }, [groups, provider, filter, searching, favourites, recents]);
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus search field once on open unless column keeps focus
  useEffect(() => {
    if (!keepFocus.current) field.current?.focus();
  }, []);
  useEffect(() => {
    scroller.current?.querySelector(`[id="model-row-${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const highlight = (at: number) => {
    const next = rows[at];
    if (next) setPicked({ harness: next.group.harness.id, model: next.model.value });
  };
  const browse = (id: string) => {
    setBrowsed(id);
    setFilter("");
    setPicked(null);
  };
  const caretAtStart = () => {
    const input = field.current;
    if (!input || document.activeElement !== input) return true;
    return input.selectionStart === 0 && input.selectionEnd === 0;
  };
  const railButtons = () => [...(rail.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      style={{ minHeight: `min(${panelHeight(groups)}px, ${maxHeight})` }}
    >
      <div className="flex min-h-0 flex-1">
        <div
          ref={rail}
          role="toolbar"
          aria-orientation="vertical"
          aria-label="Providers"
          className="flex w-11 shrink-0 flex-col px-1 py-2"
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const buttons = railButtons();
              const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
              focusHarness(buttons[movePickerIndex(at, e.key === "ArrowDown" ? 1 : -1, buttons.length)]);
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              field.current?.focus();
            }
          }}
        >
          <div
            ref={railList}
            onScroll={(event) => updateRailFade(event.currentTarget)}
            className="rc-field-fade scroll-py-5 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain [scrollbar-width:none]"
          >
            {groups.map((g) => {
              const selected = provider === g.harness.id && !searching;
              return (
                <Tooltip
                  key={g.harness.id}
                  label={g.blocked ? `${g.harness.name}: ${g.blocked}` : g.harness.name}
                  side="left"
                >
                  <button
                    type="button"
                    aria-label={g.harness.name}
                    aria-pressed={selected}
                    onClick={() => {
                      if (!selected) hapticEvent("pick");
                      browse(g.harness.id);
                    }}
                    className={cx(
                      "relative flex size-9 shrink-0 items-center justify-center rounded-full hover:bg-fill focus-visible:bg-fill",
                      selected && "bg-fill",
                      g.blocked && "opacity-45",
                    )}
                  >
                    <HarnessIcon id={g.harness.id} name={g.harness.name} size={18} />
                    {selected && (
                      <span
                        aria-hidden
                        className="rc-icon-pop absolute inset-y-2 -right-1 w-0.5 rounded-full bg-accent"
                      />
                    )}
                  </button>
                </Tooltip>
              );
            })}
          </div>
          {onAddHarness && (
            <div className="rule-t [--rc-rule-inset:0.25rem] mt-1 shrink-0 pt-1">
              <Tooltip label="Add harness" side="left">
                <button
                  type="button"
                  aria-label="Add harness"
                  onClick={onAddHarness}
                  className="flex size-9 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg focus-visible:bg-fill focus-visible:text-fg"
                >
                  <Plus size={16} />
                </button>
              </Tooltip>
            </div>
          )}
        </div>
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          onFocus={(e) => {
            if (e.target === field.current) onSearchFocus();
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "d") {
              if (shortcutFor(e) === "toggle-model-picker") return;
              e.preventDefault();
              e.stopPropagation();
              if (row) toggleStar(row.group.harness.id, row.model.value);
            } else if (e.key === "ArrowLeft") {
              if (!caretAtStart()) return;
              e.preventDefault();
              const buttons = railButtons();
              focusHarness(buttons.find((b) => b.getAttribute("aria-pressed") === "true") ?? buttons[0]);
            } else if (e.key === "ArrowRight") {
              const input = field.current;
              const atEnd =
                !input ||
                document.activeElement !== input ||
                (input.selectionStart === input.value.length && input.selectionEnd === input.value.length);
              if (onColumn && atEnd) {
                e.preventDefault();
                onColumn();
              }
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              highlight(movePickerIndex(active, e.key === "ArrowDown" ? 1 : -1, rows.length));
            } else if (e.key === "Enter") {
              if (row && !row.group.blocked) {
                e.preventDefault();
                choose(row.group, row.model.value);
              }
            }
          }}
        >
          <div className="flex items-center gap-1 p-2 pb-1">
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
                  className="flex size-8 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg aria-disabled:cursor-default"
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
              const starred = favourites.some(
                (choice) =>
                  modelKey(choice) === modelKey({ harness: item.group.harness.id, model: item.model.value }),
              );
              const selected =
                item.group.harness.id === groups[0]?.harness.id && item.model.value === current;
              return (
                <div role="presentation" key={`${item.section}:${item.group.harness.id}:${item.model.value}`}>
                  {item.section && item.section !== rows[i - 1]?.section && (
                    <div role="presentation" className={menuLabel}>
                      {item.section}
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
                      if (!selected) hapticEvent("pick");
                      choose(item.group, item.model.value);
                    }}
                    className={cx(
                      "group/model flex min-h-7 cursor-pointer items-center gap-2 rounded-menu-item px-2 py-1",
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
                      <span className="min-w-0 flex-1 truncate text-body">{name}</span>
                    </Tooltip>
                    <div className="flex shrink-0 items-center gap-1">
                      <Tooltip label={`${starred ? "Unstar" : "Star"} model (⌘D / Ctrl+D)`}>
                        <button
                          type="button"
                          aria-label={`${starred ? "Remove" : "Add"} ${name} ${starred ? "from" : "to"} favourites`}
                          aria-pressed={starred}
                          onFocus={() => highlight(i)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") event.stopPropagation();
                          }}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggleStar(item.group.harness.id, item.model.value);
                            field.current?.focus();
                          }}
                          className={cx(
                            "flex size-5 shrink-0 items-center justify-center rounded-full text-fg-muted hover:text-fg focus-visible:opacity-100 group-hover/model:opacity-100 group-focus-within/model:opacity-100",
                            starred || i === active ? "opacity-100" : "opacity-0",
                          )}
                        >
                          <span key={starred ? "on" : "off"} className="rc-icon-pop">
                            <Star size={12} fill={starred ? "currentColor" : "none"} />
                          </span>
                        </button>
                      </Tooltip>
                      <Check
                        size={13}
                        strokeWidth={2.5}
                        aria-hidden
                        className={cx("shrink-0 text-accent", !selected && "invisible")}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
            {!rows.length &&
              (searching ? (
                <div role="presentation" className="px-3 py-6 text-center">
                  <p className="text-callout text-fg">No models match “{filter.trim()}”</p>
                  <p className="mt-1 text-caption text-fg-faint">
                    Search every harness, by name or provider.
                  </p>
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
                  {groups.find((g) => g.harness.id === provider)?.blocked ?? "No models listed"}
                </div>
              ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function movePickerIndex(index: number, delta: number, count: number): number {
  return Math.min(Math.max(index + delta, 0), Math.max(count - 1, 0));
}

export function filterModelRows(groups: ModelGroup[], provider: string, filter: string) {
  const searching = !!filter.trim();
  return groups.flatMap((group) =>
    searching || group.harness.id === provider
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
  hasTraits,
  providerId,
  groups,
  model,
  pickModel,
  focusColumn,
  columnFocus,
  field,
  refreshModels,
  refreshing,
  displayName,
  label,
  efforts,
  effort,
  effortReason,
  effortIsRequested,
  fast,
  fastOn,
  allAccounts,
  accountsDisabled,
  pickEffort,
  onFast,
  pickAccount,
  focusSearch,
  columnAsk,
  modelReason,
  onAddHarness,
}: {
  cardMax: string;
  hasTraits: boolean;
  providerId: string;
  groups: ModelGroup[];
  model?: string | null;
  pickModel: (group: ModelGroup, value: string) => void;
  focusColumn: () => void;
  columnFocus: RefObject<boolean>;
  field: RefObject<HTMLInputElement | null>;
  refreshModels?: () => void;
  refreshing: boolean;
  displayName?: string | null;
  label: string;
  efforts: string[];
  effort?: string | null;
  effortReason?: string;
  effortIsRequested: boolean;
  fast: boolean;
  fastOn: boolean;
  allAccounts: AccountChip[];
  accountsDisabled: boolean;
  pickEffort: (level: string) => void;
  onFast: (on: boolean) => void;
  pickAccount: (id: string | null) => void;
  focusSearch: () => void;
  columnAsk: number;
  modelReason?: string;
  onAddHarness?: () => void;
}) {
  return (
    <div
      style={{ maxHeight: cardMax }}
      className={cx(
        "flex min-h-0 max-w-full flex-col overflow-hidden",
        hasTraits ? "w-[min(560px,calc(100vw-32px))]" : "w-[min(360px,calc(100vw-32px))]",
      )}
    >
      <div className="flex min-h-0 flex-1">
        <ModelPanel
          key={providerId}
          groups={groups}
          current={model}
          onPick={pickModel}
          onColumn={focusColumn}
          keepFocus={columnFocus}
          onSearchFocus={() => {
            columnFocus.current = false;
          }}
          fieldRef={field}
          maxHeight={cardMax}
          onRefresh={refreshModels}
          refreshing={refreshing}
          onAddHarness={onAddHarness}
        />
        {hasTraits && (
          <TraitsColumn
            model={displayName ?? label}
            levels={efforts}
            effort={effort}
            effortReason={effortReason}
            effortIsRequested={effortIsRequested}
            fast={fast}
            fastOn={fastOn}
            accounts={allAccounts}
            accountsDisabled={accountsDisabled}
            onEffort={pickEffort}
            onFast={onFast}
            onPickAccount={pickAccount}
            onSearch={focusSearch}
            focusAsk={columnFocus}
            askTick={columnAsk}
          />
        )}
      </div>
      {modelReason && (
        <p className="rule-t [--rc-rule-inset:0.75rem] flex shrink-0 items-start gap-1.5 px-3 py-2 text-caption text-fg-faint">
          <Lock size={10} className="mt-[2px] shrink-0" />
          <span>{modelReason}</span>
        </p>
      )}
    </div>
  );
}
