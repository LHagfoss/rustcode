// The composer's model pill: the model and, beside its name, its effort. It opens one card for
// everything the pill says: a strip of harness tabs on top (the current harness first), the
// browsed harness's models under it (the current one checked; typing searches every harness), and
// at the foot the current model's effort as a slider, Fast mode and the harness's login. Nothing
// switches between a model step and an effort step: picking a model keeps the card open and moves
// the keyboard to its effort. The card is as wide as the longest model name, the list as tall as
// its rows up to seven, and only the list scrolls. What the thread's harness cannot do is greyed
// out with the reason, from capability flags.

import { type CSSProperties, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { harnessPlanKey, leftPercent, shownWindow } from "../acp/rustcode";
import {
  type ConfigOption,
  effortLabel,
  type Harness,
  type HarnessAccount,
  type HarnessModel,
  modelName,
} from "../acp/types";
import {
  modelKey,
  readModelHistory,
  recentModels,
  rememberModel,
  toggleFavourite,
  writeModelHistory,
} from "../lib/modelHistory";
import { modelIconHarness, modelTitle, usageModelId } from "../lib/modelNames";
import { matchModels } from "../lib/modelSearch";
import {
  concreteModels,
  controlDisabledReason,
  defaultEffort,
  firstModel,
  listedModel,
  normalizeDefault,
  rememberedEffort,
  selectOption,
  unavailableReason,
} from "../state/harness";
import { accountSignedOut, newThreadAccountOn } from "../state/logins";
import {
  type CachedPlan,
  effortMemory,
  ensureHarnessModels,
  harnessesOn,
  lastAccountFor,
  loadMachineHarnesses,
  type NewThreadChoice,
  newThreadChoice,
  pickNewThreadAccount,
  pickNewThreadChoice,
  refreshAllHarnessModels,
  refreshHarnesses,
  setConfigOption,
  shortcutFor,
  shownPlan,
  switchThreadAccount,
  switchThreadHarness,
  toast,
  useApp,
} from "../state/store";
import type { ThreadState } from "../state/thread";
import { isRunning } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { CardPopover } from "./cardPopover";
import { HarnessIcon } from "./HarnessIcon";
import { Check, ChevronUp, Lock, RefreshCw, Search, Star, Zap } from "./icons";
import { type AccountChip, EffortSection } from "./ModelEffort";
import { cx, MenuSearchField, menuLabel, Skeleton, Tooltip } from "./primitives";

interface Choice {
  value: string;
  name: string;
  description?: string;
}

/**
 * The effort steps from lowest to highest, so `off` sits at the left of the track whatever
 * order the harness listed them in. Unknown values follow the known ones, in the harness's order.
 */
const EFFORT_ORDER = ["off", "none", "default", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The card's ceiling: as tall as the longest list it shows, and never past the room the window has
 * under the pill. 360 keeps it as tall as it is wide; the 16px is the panel's own padding, which
 * the window's room already counts.
 */
const CARD_MAX = "min(360px, calc(var(--radix-popper-available-height, 360px) - 16px))";

export function orderEfforts(efforts: string[]): string[] {
  const rank = (value: string) => {
    const at = EFFORT_ORDER.indexOf(value.toLowerCase());
    return at < 0 ? EFFORT_ORDER.length : at;
  };
  return efforts
    .map((value, index) => ({ value, index }))
    .sort((a, b) => rank(a.value) - rank(b.value) || a.index - b.index)
    .map((entry) => entry.value);
}

/**
 * The effort a model keeps after its levels changed: the level it was last left on (`remembered`),
 * else the chosen one while the new list still has it, else the model's own default (the lowest
 * step when it names none).
 */
export function clampEffort(
  model: HarnessModel | undefined,
  efforts: string[],
  effort: string | null | undefined,
  remembered?: string | null,
): string | null {
  if (remembered && efforts.includes(remembered)) return remembered;
  if (effort && efforts.includes(effort)) return effort;
  return defaultEffort(model, efforts);
}

/** One write a model row makes on a thread: its config option and the value to set. */
export interface ModelWrite {
  configId: "model" | "effort";
  value: string;
}

/**
 * What a model row writes on an open thread, in order. The model comes first and the level it
 * brings second: the harness keeps a level per model from what the thread runs when the write
 * lands, so an effort sent beside its model would be filed under the model it replaced. A
 * harness's model brings the level it was last left on (`remembered`), else its own default. The
 * level is clamped from nothing after a switch to another harness, which never keeps this one's
 * effort, and from `effort` inside one harness, where the level picked here may stay.
 */
export function modelThreadWrites(
  model: HarnessModel | undefined,
  value: string,
  effort: string | null | undefined,
  remembered: string | null | undefined,
  sameHarness: boolean,
): ModelWrite[] {
  const levels = orderEfforts(model?.efforts ?? []);
  const next = clampEffort(model, levels, sameHarness ? effort : null, remembered);
  const writes: ModelWrite[] = [{ configId: "model", value }];
  // A model that lists no levels keeps the effort the thread had.
  if (next && (sameHarness ? next !== effort : true)) writes.push({ configId: "effort", value: next });
  return writes;
}

/**
 * Writes them one after another, so each lands on the thread the one before it left. `write` is
 * the store's `setConfigOption` unless a test hands in its own.
 */
export function writeModelPick(
  id: string,
  writes: ModelWrite[],
  write: (id: string, configId: string, value: string) => Promise<unknown> = setConfigOption,
): Promise<void> {
  return writes
    .reduce<Promise<unknown>>(
      (chain, next) => chain.then(() => write(id, next.configId, next.value)),
      Promise.resolve(),
    )
    .then(() => undefined);
}

export type { AccountChip };

/**
 * What is left of a login's plan, in percent: its shortest window, read from the plan cache the
 * composer's meter reads. Null when no plan was read for it (or the login is gone).
 */
export function accountLeft(
  cache: Record<string, CachedPlan>,
  harness: string,
  account: string | null | undefined,
): number | null {
  if (account === undefined) return null;
  const { plan } = shownPlan(undefined, cache[harnessPlanKey(harness, account)]);
  const window = plan ? shownWindow(plan) : undefined;
  return window ? leftPercent(window) : null;
}

/** A harness's logins, only when there is a choice to make between them. */
export function shownAccounts(chips: AccountChip[]): AccountChip[] {
  return chips.length > 1 ? chips : [];
}

function catalogModelName(model: Choice): string {
  return (model.name || model.value).trim().replace(/\s+/g, " ") || model.value;
}

/** Clean up known ids while respecting model names supplied by the catalog. */
export function modelDisplayName(model: Choice): string {
  const name = catalogModelName(model);
  return name === model.value ? (modelName(name) ?? name) : modelTitle(name);
}

/**
 * The provider an id names, when it carries one: `anthropic/claude-sonnet` is Anthropic's, and
 * `openrouter/anthropic/claude-sonnet` is the same model through OpenRouter, a different one to
 * pick. Null for an id without a `provider/` prefix, which is one harness's own list.
 */
export function modelProviderOf(value: string): string | null {
  const at = value.lastIndexOf("/");
  return at > 0 ? value.slice(0, at) : null;
}

/**
 * One row per model. A harness can list the same model twice: one id twice (a cached listing merged
 * with a fresh one), or two ids under one name (an alias beside the dated id it names). The harness's
 * own order is kept, so the model it puts first stays first; of two rows sharing a name the one it
 * recommends (`recommended`, the model the harness runs or was last left on) wins, else the first it
 * listed. Ids are matched exactly, names case- and space-insensitively.
 *
 * A name only holds within one provider: two providers can each list a `Claude Sonnet`
 * (`anthropic/…` and `openrouter/anthropic/…`), and hiding either would lose a model the user came
 * to pick. Such a pair stays two rows, which `repeatedModelNames` marks so the row can say which
 * provider it comes from.
 */
export function dedupeModels(models: Choice[], recommended?: string | null): Choice[] {
  const seen = new Set<string>();
  const byName = new Map<string, number>();
  const rows: Choice[] = [];
  for (const model of models) {
    if (seen.has(model.value)) continue;
    seen.add(model.value);
    const key = `${modelProviderOf(model.value) ?? ""}\u0000${catalogModelName(model).toLowerCase()}`;
    const at = byName.get(key);
    if (at === undefined) {
      byName.set(key, rows.length);
      rows.push(model);
    } else if (recommended && model.value === recommended && rows[at]!.value !== recommended) {
      // The name keeps the harness's place for it; the recommended id takes that place.
      rows[at] = model;
    }
  }
  return rows;
}

/**
 * The names one harness's list holds more than once, so a row among them can name its provider
 * instead of reading as its neighbour.
 */
export function repeatedModelNames(models: Choice[]): Set<string> {
  const counts = new Map<string, number>();
  for (const model of models) {
    const key = modelDisplayName(model).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
}

/** One harness's models in the list, with what the list needs to offer them. */
interface ModelGroup {
  harness: Harness;
  /** Why none of them can be chosen now: not installed, or a running turn keeps its harness. */
  blocked?: string;
  models: Choice[];
}

/**
 * What the effort pill reads: the level the model runs at, else the login the thread runs on, else
 * Fast mode, else nothing, and then there is no pill. A harness that sets its own effort names no
 * level.
 */
export function traitsLabel({
  levels,
  effort,
  effortReason,
  accounts,
  fast,
}: {
  levels: string[];
  effort?: string | null;
  effortReason?: string;
  accounts: AccountChip[];
  fast: boolean;
}): string | null {
  if (!effortReason && levels.length > 0 && effort) return effortLabel(effort);
  if (accounts.length) return accounts.find((chip) => chip.selected)?.name ?? "Account";
  return fast ? "Fast mode" : null;
}

/** A model row's height, and the most rows the list shows before it scrolls. */
const ROW_PX = 28;
const MAX_ROWS = 7;
/** The list's padding and a section label, as the card draws them. */
const LIST_PAD_PX = 8;
const LABEL_PX = 27;

/**
 * The list's ceiling: `MAX_ROWS` rows and the section labels among them, so a short list leaves no
 * gap above the effort and a long one scrolls.
 */
export function listMaxHeight(rows: number, labels: number): number {
  const shown = Math.min(rows, MAX_ROWS);
  return LIST_PAD_PX + shown * ROW_PX + Math.min(labels, shown) * LABEL_PX;
}

/** The fade at each end of a scrolled list, in px: none at an end the list cannot scroll past. */
export function edgeFade(top: number, height: number, client: number): { top: number; bottom: number } {
  return { top: top > 1 ? 24 : 0, bottom: height - client - top > 1 ? 24 : 0 };
}

/**
 * A trailing context size in a model's name (`Opus 5.5 1M`, from a `[1m]` id), split off so the
 * row can draw it quieter than the name.
 */
export function splitContextTag(name: string): { name: string; tag: string | null } {
  const match = /^(.*\S)\s+(\d+(?:\.\d+)?[KM])$/.exec(name);
  return match ? { name: match[1]!, tag: match[2]! } : { name, tag: null };
}

/**
 * The card's model half: a strip of harness tabs (the browsed one names its harness) over that
 * harness's models, the current model checked. The search sits behind the strip's magnifier, and
 * typing anywhere in the card opens it over every harness. ↑↓ move the highlight (the current model
 * until the user moves), ⏎ picks it, ←→ outside the search move between harnesses, Esc in the
 * search closes it.
 */
function ModelPanel({
  groups,
  current,
  onPick,
  keepFocus,
  onSearchFocus,
  fieldRef,
  typeRef,
  escapeRef,
  onRefresh,
  refreshing = false,
}: {
  groups: ModelGroup[];
  current?: string | null;
  onPick: (group: ModelGroup, value: string) => void;
  /** A model was just picked: the card's focus is on the effort and stays there. */
  keepFocus: RefObject<boolean>;
  /** The search took the keyboard: nothing is waiting for the effort any more. */
  onSearchFocus: () => void;
  /** The search field. */
  fieldRef: RefObject<HTMLInputElement | null>;
  /** Set by the panel: opens the search with a character typed elsewhere in the card. */
  typeRef: RefObject<((char: string) => void) | null>;
  /** Set by the panel: closes an open search, and says whether there was one to close. */
  escapeRef: RefObject<(() => boolean) | null>;
  /** Lists every harness's models again, past the engine's model cache. */
  onRefresh?: () => void;
  /** A Refresh models runs. */
  refreshing?: boolean;
}) {
  const [filter, setFilter] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [favourites, setFavourites] = useState(() => readModelHistory("favourites"));
  const [recents, setRecents] = useState(() => readModelHistory("recents"));
  const [fade, setFade] = useState({ top: 0, bottom: 0 });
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
  const panel = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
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
    const own = normal.filter(
      (row) => !pinned.has(modelKey({ harness: row.group.harness.id, model: row.model.value })),
    );
    const extra = [...saved(favourites, "Favourites"), ...saved(recentModels(recents, favourites), "Recent")];
    // With nothing pinned the strip already names the harness: its list needs no label of its own.
    const section = extra.length
      ? (groups.find((g) => g.harness.id === provider)?.harness.name ?? "Models")
      : "";
    return [...extra, ...own.map((row) => ({ ...row, section }))];
  }, [groups, provider, filter, searching, favourites, recents]);
  const labels = new Set(rows.map((row) => row.section).filter(Boolean)).size;
  const shared = useMemo(
    () => new Map(groups.map((group) => [group.harness.id, repeatedModelNames(group.models)])),
    [groups],
  );
  // The card's width: the longest name any harness lists, so moving along the strip never resizes it.
  const widest = useMemo(() => {
    let best: { group: ModelGroup; model: Choice } | null = null;
    let length = 0;
    for (const group of groups)
      for (const model of group.models) {
        const name = modelDisplayName(model);
        if (name.length > length) {
          length = name.length;
          best = { group, model };
        }
      }
    return best;
  }, [groups]);
  const marker = picked ?? (current ? { harness: groups[0]?.harness.id ?? "", model: current } : null);
  const found = marker
    ? rows.findIndex((r) => r.group.harness.id === marker.harness && r.model.value === marker.model)
    : -1;
  const active = Math.max(found, 0);
  const row = rows[active];
  // biome-ignore lint/correctness/useExhaustiveDependencies: on mount only
  useEffect(() => {
    if (!keepFocus.current) panel.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    scroller.current?.querySelector(`[id="model-row-${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const measure = () => {
    const el = scroller.current;
    if (!el) return;
    const next = edgeFade(el.scrollTop, el.scrollHeight, el.clientHeight);
    if (next.top !== fade.top || next.bottom !== fade.bottom) setFade(next);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new list may start or stop scrolling
  useEffect(measure, [rows]);
  const highlight = (at: number) => {
    const next = rows[at];
    if (next) setPicked({ harness: next.group.harness.id, model: next.model.value });
  };
  const browse = (id: string) => {
    setBrowsed(id);
    setFilter("");
    setSearchOpen(false);
    setPicked(null);
  };
  const openSearch = (text = "") => {
    setSearchOpen(true);
    setFilter((value) => value + text);
    requestAnimationFrame(() => field.current?.focus());
  };
  const closeSearch = () => {
    setFilter("");
    setSearchOpen(false);
    panel.current?.focus({ preventScroll: true });
  };
  typeRef.current = openSearch;
  escapeRef.current = () => {
    if (!searchOpen) return false;
    closeSearch();
    return true;
  };
  const at = groups.findIndex((g) => g.harness.id === provider);
  return (
    <div
      ref={panel}
      tabIndex={-1}
      className="flex min-h-0 min-w-0 flex-col outline-none"
      onFocus={(e) => {
        if (e.target === field.current || e.target === panel.current) onSearchFocus();
      }}
      onKeyDown={(e) => {
        const inField = e.target === field.current;
        if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "d") {
          if (shortcutFor(e) === "toggle-model-picker") return;
          e.preventDefault();
          e.stopPropagation();
          if (row) toggleStar(row.group.harness.id, row.model.value);
        } else if (e.key === "Backspace" && inField && !filter) {
          e.preventDefault();
          closeSearch();
        } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !inField && !searchOpen) {
          e.preventDefault();
          const next = groups[movePickerIndex(at, e.key === "ArrowRight" ? 1 : -1, groups.length)];
          if (next) browse(next.harness.id);
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          highlight(movePickerIndex(active, e.key === "ArrowDown" ? 1 : -1, rows.length));
        } else if (e.key === "Enter") {
          if (row && !row.group.blocked && (inField || e.target === panel.current)) {
            e.preventDefault();
            choose(row.group, row.model.value);
          }
        } else if (!inField && !e.altKey && !e.ctrlKey && !e.metaKey && e.key.length === 1 && e.key !== " ") {
          e.preventDefault();
          openSearch(e.key);
        }
      }}
    >
      <div className="flex h-9 shrink-0 items-center gap-0.5 p-1.5 pb-0.5">
        {searchOpen ? (
          <MenuSearchField
            value={filter}
            onChange={setFilter}
            placeholder="Search all models"
            label="Search models"
            size="sm"
            inputRef={field}
            controls="model-list"
            activeDescendant={rows[active] ? `model-row-${active}` : undefined}
            onClear={closeSearch}
            className="flex-1"
          />
        ) : (
          <>
            <div role="toolbar" aria-label="Providers" className="flex min-w-0 items-center gap-0.5">
              {groups.map((g) => {
                const selected = provider === g.harness.id;
                return (
                  <Tooltip
                    key={g.harness.id}
                    label={g.blocked ? `${g.harness.name}: ${g.blocked}` : g.harness.name}
                    side="top"
                  >
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={g.harness.name}
                      aria-pressed={selected}
                      onClick={() => {
                        browse(g.harness.id);
                        panel.current?.focus({ preventScroll: true });
                      }}
                      className={cx(
                        "flex h-7 shrink-0 items-center rounded-full px-1.5 text-sub",
                        selected ? "bg-fill text-fg" : "text-fg-faint hover:bg-fill-subtle hover:text-fg",
                        g.blocked && "opacity-45",
                      )}
                    >
                      <HarnessIcon id={g.harness.id} name={g.harness.name} size={16} mono={!selected} />
                      <span
                        className="overflow-hidden whitespace-nowrap transition-[max-width] duration-200 ease-snappy"
                        style={{ maxWidth: selected ? 140 : 0 }}
                      >
                        <span className="ps-1.5 pe-1">{g.harness.name}</span>
                      </span>
                    </button>
                  </Tooltip>
                );
              })}
            </div>
            <div className="ms-auto flex shrink-0 items-center">
              {onRefresh && (
                <Tooltip label={refreshing ? "Refreshing models…" : "Refresh models"}>
                  <button
                    type="button"
                    aria-label="Refresh models"
                    aria-busy={refreshing}
                    aria-disabled={refreshing}
                    onClick={refreshing ? undefined : onRefresh}
                    className="flex size-7 items-center justify-center rounded-full text-fg-faint hover:bg-fill-subtle hover:text-fg aria-disabled:cursor-default"
                  >
                    <RefreshCw size={13} className={cx(refreshing && "animate-spin")} />
                  </button>
                </Tooltip>
              )}
              <Tooltip label="Search models (or just type)">
                <button
                  type="button"
                  aria-label="Search models"
                  onClick={() => openSearch()}
                  className="flex size-7 items-center justify-center rounded-full text-fg-faint hover:bg-fill-subtle hover:text-fg"
                >
                  <Search size={14} />
                </button>
              </Tooltip>
            </div>
          </>
        )}
      </div>
      {widest && (
        <div aria-hidden className="invisible h-0 overflow-hidden px-1.5">
          <ModelRowBody
            name={modelDisplayName(widest.model)}
            iconHarness={modelIconHarness(widest.model.value)}
            group={widest.group}
            providerName={modelProviderOf(widest.model.value)}
            starred
            selected
          />
        </div>
      )}
      <div
        ref={scroller}
        id="model-list"
        role="listbox"
        aria-label="Models"
        onScroll={measure}
        style={
          {
            maxHeight: listMaxHeight(Math.max(rows.length, 1), labels),
            "--rc-fade-top": `${fade.top}px`,
            "--rc-fade-bottom": `${fade.bottom}px`,
          } as CSSProperties
        }
        className="rc-field-fade min-h-0 min-w-0 overflow-y-auto overscroll-contain px-1.5 py-1 [scrollbar-width:thin]"
      >
        {rows.map((item, i) => {
          const name = modelDisplayName(item.model);
          const providerName = shared.get(item.group.harness.id)?.has(name.toLowerCase())
            ? modelProviderOf(item.model.value)
            : null;
          const starred = favourites.some(
            (choice) =>
              modelKey(choice) === modelKey({ harness: item.group.harness.id, model: item.model.value }),
          );
          const selected = item.group.harness.id === groups[0]?.harness.id && item.model.value === current;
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
                onClick={() => !item.group.blocked && choose(item.group, item.model.value)}
                className={cx(
                  "group/model flex h-7 cursor-pointer items-center gap-2 rounded-lg px-2",
                  i === active && "bg-fill",
                  item.group.blocked && "opacity-45",
                )}
              >
                <ModelRowBody
                  name={name}
                  iconHarness={modelIconHarness(item.model.value)}
                  group={item.group}
                  providerName={providerName}
                  starred={starred}
                  selected={selected}
                  active={i === active}
                  onStar={() => {
                    toggleStar(item.group.harness.id, item.model.value);
                    panel.current?.focus({ preventScroll: true });
                  }}
                  onStarFocus={() => highlight(i)}
                />
              </div>
            </div>
          );
        })}
        {!rows.length &&
          (searching ? (
            <p role="presentation" className="px-2 py-2 text-callout text-fg-muted">
              No models match “{filter.trim()}”
            </p>
          ) : (
            <p role="presentation" className="px-2 py-2 text-callout text-fg-muted">
              {groups.find((g) => g.harness.id === provider)?.blocked ?? "No models listed"}
            </p>
          ))}
      </div>
    </div>
  );
}

/** A model row's contents: its harness's icon, its name with the context size quieter, star and check. */
function ModelRowBody({
  name,
  iconHarness,
  group,
  providerName,
  starred,
  selected,
  active,
  onStar,
  onStarFocus,
}: {
  name: string;
  iconHarness?: string | null;
  group: ModelGroup;
  providerName: string | null;
  starred: boolean;
  selected: boolean;
  active?: boolean;
  onStar?: () => void;
  onStarFocus?: () => void;
}) {
  const split = splitContextTag(name);
  return (
    <>
      <HarnessIcon
        id={iconHarness ?? group.harness.id}
        name={iconHarness ? undefined : group.harness.name}
        size={14}
      />
      <span
        className={cx(
          "min-w-0 truncate text-callout",
          selected ? "text-fg" : "text-fg-muted group-hover/model:text-fg",
        )}
      >
        {split.name}
      </span>
      {split.tag && <span className="shrink-0 text-sub text-fg-faint">{split.tag}</span>}
      {providerName && <span className="shrink-0 truncate text-caption text-fg-faint">{providerName}</span>}
      <div className="ms-auto flex shrink-0 items-center gap-1 ps-2">
        <Tooltip label={`${starred ? "Unstar" : "Star"} model (⌘D / Ctrl+D)`}>
          <button
            type="button"
            tabIndex={-1}
            aria-label={`${starred ? "Remove" : "Add"} ${name} ${starred ? "from" : "to"} favourites`}
            aria-pressed={starred}
            onFocus={onStarFocus}
            onClick={(event) => {
              event.stopPropagation();
              onStar?.();
            }}
            className={cx(
              "flex size-5 shrink-0 items-center justify-center rounded-inline text-fg-muted hover:text-fg focus-visible:opacity-100 group-hover/model:opacity-100",
              starred || active ? "opacity-100" : "opacity-0",
            )}
          >
            <Star size={12} fill={starred ? "currentColor" : "none"} />
          </button>
        </Tooltip>
        <Check
          size={13}
          strokeWidth={2.5}
          aria-hidden
          className={cx("shrink-0 text-accent", !selected && "invisible")}
        />
      </div>
    </>
  );
}

export function movePickerIndex(index: number, delta: number, count: number): number {
  return Math.min(Math.max(index + delta, 0), Math.max(count - 1, 0));
}

export function filterModelRows(groups: ModelGroup[], provider: string, filter: string) {
  const searching = !!filter.trim();
  return groups.flatMap((group) =>
    searching || group.harness.id === provider
      ? // The id is searched beside the name: on a harness whose models are `provider/model`, the
        // provider is only in the id, and that is what the user types to narrow the list.
        (searching
          ? matchModels(
              filter,
              group.models.map((model) => ({ name: modelDisplayName(model), id: model.value, model })),
            ).shown.map(({ model }) => model)
          : group.models
        ).map((model) => ({ group, model }))
      : [],
  );
}

export function pillLabel(model?: string | null): string {
  if (!model || model === "default") return "Model";
  return model.replace(/^(?:[\w.-]+\/)+(?=\S)/, "");
}

const NO_CONFIG: ConfigOption[] = [];
const NO_PLANS: Record<string, CachedPlan> = {};

/** A built-in model list known from any open thread, for a new thread before it exists. */
function firstConfig(threads: Record<string, ThreadState>): ConfigOption[] {
  for (const id in threads) {
    const options = threads[id]!.configOptions;
    if (options.length) return options;
  }
  return NO_CONFIG;
}

/**
 * What the picker offers: a thread's own config options (a restored external thread whose harness
 * has not started again lists only its own model: the harness's listed models fill in), or for a
 * new thread the harness's listed models (an external harness lists them once asked, see
 * `ensureHarnessModels`), else the built-in list an open thread knows. With no effort chosen the
 * steps sit on the model's default effort.
 */
export function pickerModels(
  thread: ThreadState | undefined,
  harness: Harness | undefined,
  effective: NewThreadChoice,
  knownConfig: ConfigOption[],
): {
  models: Choice[];
  efforts: string[];
  model: string | null | undefined;
  effort: string | null | undefined;
} {
  const listedModels = (h: Harness) => h.models.map((m) => ({ value: m.id, name: m.name }));
  if (thread) {
    const m = selectOption(thread.configOptions, "model");
    const e = selectOption(thread.configOptions, "effort");
    let models = m?.choices ?? [];
    let efforts = e?.choices.map((c) => c.value) ?? [];
    let effort: string | null | undefined = e?.current;
    const external = !!harness && !harness.builtin;
    if (external && models.length <= 1 && harness.models.length > models.length) {
      const own = models.filter((c) => !harness.models.some((x) => x.id === c.value));
      models = [...own, ...listedModels(harness)];
    }
    if (external && !efforts.length && harness.capabilities.effort) {
      const listed = harness.models.find((x) => x.id === m?.current);
      efforts = listed?.efforts ?? [];
      effort = defaultEffort(listed, efforts);
    }
    const id = harness?.id ?? thread.harness?.id ?? "";
    const visible = concreteModels(
      id,
      models.map((choice) => ({
        id: choice.value,
        name: harness?.models.find((entry) => entry.id === choice.value)?.name || choice.name || choice.value,
        description: choice.description,
      })),
    );
    return {
      models: visible.map(({ id, name, description }) => ({ value: id, name, description })),
      model: listedModel(id, visible, m?.current)?.id ?? m?.current,
      efforts: orderEfforts(efforts),
      effort,
    };
  }
  if (harness?.models.length) {
    // A stale default (a model the harness no longer lists) falls back to the model an open
    // built-in thread is on, else the harness's first.
    const visible = concreteModels(harness.id, harness.models);
    const current = harness.builtin ? selectOption(knownConfig, "model")?.current : undefined;
    const entry =
      listedModel(harness.id, visible, effective.model) ??
      listedModel(harness.id, visible, current) ??
      firstModel(harness.id, visible);
    const model = entry?.id;
    const efforts = entry?.efforts ?? [];
    const effort =
      effective.effort && efforts.includes(effective.effort)
        ? effective.effort
        : defaultEffort(entry, efforts);
    return {
      models: visible.map((m) => ({ value: m.id, name: m.name })),
      model,
      efforts: orderEfforts(efforts),
      effort,
    };
  }
  // A new thread on an external harness that has not listed its models yet: its own choice, never
  // another thread's. `knownConfig` is whichever thread happens to be open, so it can only speak for
  // the built-in harness: that thread's effort is not this harness's, its model name is not one this
  // harness runs, and picking an effort here sends the shown model with the choice (`setChoice`).
  if (harness && !harness.builtin) {
    return { models: [], model: effective.model, efforts: [], effort: effective.effort };
  }
  // The built-in harness, or no snapshot yet: the model and effort list an open thread knows.
  const m = selectOption(knownConfig, "model");
  const e = selectOption(knownConfig, "effort");
  return {
    models: m?.choices ?? [],
    model: effective.model ?? m?.current,
    efforts: orderEfforts(e?.choices.map((c) => c.value) ?? []),
    effort: effective.effort ?? e?.current,
  };
}

export function ModelPicker({ thread }: { thread?: ThreadState }) {
  // The computer this picker speaks for: an open thread's own machine, or for a new thread the one
  // **Run on** names. Its harnesses, models and logins are that machine's, read over its connection
  // (docs/desktop.md › Several machines).
  const host = useApp((s) => (thread ? splitThreadKey(thread.id).host : s.newThreadHost));
  const harnesses = useApp((s) => harnessesOn(s, host));
  const choice = useApp((s) => s.newThread);
  // The first open thread's config options: stable while a reply streams, so the picker does not re-render per chunk.
  const knownConfig = useApp((s) => firstConfig(s.threads));
  // A machine's list is read when its picker appears, and kept: only this computer's engine reads
  // its own on connect (state/store.ts `refreshHarnesses`).
  useEffect(() => {
    if (host) void loadMachineHarnesses(host, { report: false });
  }, [host]);
  const [open, setOpenState] = useState(false);
  // Bumped by a model pick so the effort re-reads its focus request (a ref alone renders nothing).
  const [columnAsk, setColumnAsk] = useState(0);
  // The model list and the effort share the keyboard: a model pick hands it to the slider, and a
  // printed character there takes it back to the search.
  const field = useRef<HTMLInputElement | null>(null);
  const typeInSearch = useRef<((char: string) => void) | null>(null);
  const escapeSearch = useRef<(() => boolean) | null>(null);
  const columnFocus = useRef(false);
  // Every opening starts on the search.
  const setOpen = (next: boolean) => {
    if (next) columnFocus.current = false;
    setOpenState(next);
  };
  const ask = useApp((s) => s.modelPickerAsk);
  const seenAsk = useRef(ask);
  useEffect(() => {
    if (!ask || ask === seenAsk.current) return;
    seenAsk.current = ask;
    const next = !ask.toggle || !open;
    if (next) columnFocus.current = false;
    setOpenState(next);
  }, [ask, open]);

  const isNew = !thread;
  // The project's own default belongs to this computer's folders, so a machine's picker never
  // reads it; a pick is still the draft, and wins over it (`state/store.ts` `newThreadChoice`).
  const projectCwd = useApp((s) => (host ? "" : s.projectCwd));
  const effective: NewThreadChoice = newThreadChoice({ newThread: choice, harnesses, projectCwd }) ?? {
    harness: "rustcode",
    model: null,
    effort: null,
  };
  const harness = harnesses?.harnesses.find(
    (h) => h.id === (isNew ? effective.harness : (thread?.harness?.id ?? "rustcode")),
  );
  const caps = isNew ? harness?.capabilities : thread?.harness?.capabilities;
  // A new thread starts on one of the harness's named accounts while it has
  // any (state/logins.ts); an open thread keeps its own, so the picker says
  // what it really runs on.
  const signedOut = useApp((s) => s.signedOutLogins);
  const newAccount = useApp((s) => newThreadAccountOn(harness, s.newThreadAccount, s.signedOutLogins));
  const account = isNew ? newAccount : (thread?.harness?.account ?? null);
  // A running thread keeps its login, as it keeps its harness.
  const accountBlocked = !isNew && isRunning(thread);
  // What is left of each login's plan: this computer's plan read, which a paired machine's logins
  // have no part in.
  const planCache = useApp((s) => (host ? NO_PLANS : s.planCache));
  const engineReady = useApp((s) => (host ? s.connectedHosts.includes(host) : s.engine.phase === "ready"));

  const { models, efforts, model, effort } = pickerModels(thread, harness, effective, knownConfig);
  const fast = thread?.configOptions.find((o) => o.id === "fast" && o.type === "boolean");
  const harnessName = harness?.name ?? "This harness";
  const effortReason = controlDisabledReason("effort", caps, harnessName);

  const setChoice = (next: Partial<NewThreadChoice>) => {
    const merged = { ...effective, model: model ?? null, effort: effort ?? null, ...next };
    pickNewThreadChoice(harnesses ? normalizeDefault(harnesses, merged) : merged, host);
  };
  const pickEffort = (value: string) => {
    if (value === effort) return;
    if (thread) void setConfigOption(thread.id, "effort", value);
    else setChoice({ effort: value });
  };
  /**
   * A login row. A new thread keeps the choice for its next one; an idle
   * thread moves to it with the conversation so far as a summary, exactly as
   * switching harness does.
   */
  const pickAccount = (id: string | null) => {
    if (!harness) return;
    if (isNew) pickNewThreadAccount(id, host);
    // The row of the login the thread is already on asks nothing of the engine.
    else if (thread && !isRunning(thread) && (thread.harness?.account ?? null) !== id)
      void switchThreadAccount(thread.id, id);
  };

  /** The login rows the card shows: the thread's own harness, its named logins and its state. */
  const accountChips = (h: Harness): AccountChip[] => {
    const named = h.accounts ?? [];
    const chip = (a: HarnessAccount, selected: boolean): AccountChip => ({
      id: a.id,
      name: a.name,
      selected,
      left: accountLeft(planCache, h.id, a.id),
      // A definite `needs_login` is as signed out as a row the plan read saw.
      signedOut: a.auth === "needs_login" || accountSignedOut(h.id, a.id, signedOut),
    });
    // A new thread starts on one of the named logins while the harness has any.
    if (isNew) return named.map((a) => chip(a, a.id === account));
    const own = account;
    const chips: AccountChip[] = [];
    // A thread from before this harness had accounts keeps its own sign-in:
    // it stays readable and is only moved by hand.
    if (!own && named.length)
      chips.push({
        id: null,
        name: "Original login",
        selected: true,
        left: accountLeft(planCache, h.id, null),
      });
    // Its login was removed from Settings; without another, its way back is
    // the harness's own sign-in.
    if (own && !named.some((a) => a.id === own)) {
      chips.push({ id: undefined, name: "Removed", selected: true, gone: true });
      if (!named.length) chips.push({ id: null, name: "Harness login", selected: false });
    }
    chips.push(...named.map((a) => chip(a, own === a.id)));
    return chips;
  };

  // The harnesses worth listing: RustCode turned off in Settings › Harnesses leaves the list unless
  // the thread is on it already.
  const providerId = isNew ? effective.harness : (harness?.id ?? "rustcode");
  const providers = (harnesses?.harnesses ?? []).filter(
    (h) => !h.builtin || h.enabled || h.id === providerId,
  );
  const canSwitch = isNew || !isRunning(thread);
  // The current harness first, then the rest in the order Settings lists them.
  const ordered = [
    ...providers.filter((h) => h.id === providerId),
    ...providers.filter((h) => h.id !== providerId),
  ];
  const groups: ModelGroup[] = ordered.map((h) => {
    const isCurrent = h.id === providerId;
    const listed = isCurrent
      ? models
      : concreteModels(h.id, h.models).map((m) => ({ value: m.id, name: m.name }));
    return {
      harness: h,
      blocked: unavailableReason(h) ?? (isCurrent || canSwitch ? undefined : "Stop the turn to switch"),
      // One row per model: the model this thread runs, else the one its last pick was, is the row a
      // name shared by two ids keeps.
      models: dedupeModels(listed, isCurrent ? model : (h.last?.model ?? null)),
    };
  });
  // The current harness's logins: the card's foot names the one in use (with what is left of its
  // plan) and opens the rest, while the pill names one only when there is a choice between them.
  const allAccounts = harness ? accountChips(harness) : [];
  const accountRows = shownAccounts(allAccounts);

  // An external harness lists its models only when asked: ask for every harness on show once the
  // card opens, so a group never sits empty behind a "no models" line it could have answered.
  const listing = groups
    .filter((g) => !g.blocked && !g.models.length)
    .map((g) => g.harness.id)
    .join();
  useEffect(() => {
    if (!open || !engineReady || !listing) return;
    for (const id of listing.split(",")) void ensureHarnessModels(id, host);
  }, [open, engineReady, listing, host]);
  // The list read at connect goes stale: a harness installed or signed in since, or a model list
  // the engine listed again after the harness updated (it does so in the background once the
  // cached one is a day old or from another version). Each open reads it again, so the card shows
  // what the engine knows now rather than what it knew when the app started.
  useEffect(() => {
    if (!open || !engineReady) return;
    if (host) void loadMachineHarnesses(host, { report: false, refresh: true });
    else void refreshHarnesses();
  }, [open, engineReady, host]);

  // Refresh models: every harness on this machine is started again to list its models, for a model
  // added since the engine's cached list (refreshed on its own only once a day or on a new version).
  const [refreshing, setRefreshing] = useState(false);
  const refreshModels = () => {
    setRefreshing(true);
    void refreshAllHarnessModels(host)
      .then((failed) => {
        if (failed)
          toast(`${failed} ${failed === 1 ? "harness" : "harnesses"} could not list models.`, "error");
      })
      .finally(() => setRefreshing(false));
  };

  /**
   * A model row. In the current harness it is set in place and the level the
   * new model does not offer is clamped to its default; another harness is
   * switched to with its remembered login, as its model row always did. A
   * model with levels turns the card to its effort step; one without closes it.
   */
  const pickModel = (group: ModelGroup, value: string) => {
    if (group.blocked) return;
    // The level the model was last left on, so picking it again returns to that level; a level
    // its list no longer offers is left to the model's default (`clampEffort`).
    const entry = group.harness.models.find((m) => m.id === value);
    const remembered = rememberedEffort(effortMemory(), group.harness.id, value);
    const levels = orderEfforts(entry?.efforts ?? []);
    // A model with levels or logins keeps the card open for them; the keyboard follows to its levels.
    if (levels.length) {
      columnFocus.current = true;
      setColumnAsk((n) => n + 1);
    } else setOpen(false);
    const same = group.harness.id === providerId;
    if (same) {
      if (thread) void writeModelPick(thread.id, modelThreadWrites(entry, value, effort, remembered, true));
      else {
        // A harness that lists no levels for the model keeps the effort it had.
        const next = clampEffort(entry, levels, effort, remembered);
        setChoice(levels.length ? { model: value, effort: next } : { model: value });
      }
    } else if (isNew) {
      // Another harness's model brings the level it was last left on, never this harness's
      // effort: the choice normalizes it, and its remembered account goes with it.
      setChoice({
        harness: group.harness.id,
        model: value,
        effort: clampEffort(entry, levels, null, remembered),
      });
      pickNewThreadAccount(
        newThreadAccountOn(group.harness, lastAccountFor(group.harness.id), signedOut),
        host,
      );
    } else if (thread) {
      // The harness's remembered login goes with the model, as a login row would, and the model
      // brings the level it was last left on once the switch lands. That harness never keeps
      // this one's effort, so the level is clamped from nothing.
      const account = newThreadAccountOn(group.harness, lastAccountFor(group.harness.id), signedOut);
      const writes = modelThreadWrites(entry, value, null, remembered, false);
      void switchThreadHarness(thread.id, group.harness.id, account).then((switched) => {
        if (switched) void writeModelPick(thread.id, writes);
      });
    }
  };

  // A catalog name is shown as it is; a bare id reads without its `provider/` prefix.
  const catalogName = models.find((item) => item.value === model)?.name;
  const displayName =
    catalogName && catalogName !== model
      ? modelTitle(catalogName)
      : modelName(usageModelId(providerId, model ?? undefined));
  const label = pillLabel(displayName);
  // Why the current harness's model is not this card's to change (one that picks its own).
  const modelReason = controlDisabledReason("model", caps, harnessName);
  const traits = traitsLabel({
    levels: efforts,
    effort,
    effortReason,
    accounts: accountRows,
    fast: !!fast,
  });

  // Nothing to show until the engine lists harnesses (or the thread its options): a placeholder pill.
  if (!harnesses && !thread?.configOptions.length) {
    return (
      <span role="status" aria-label="Loading models" className="flex h-[30px] items-center">
        <Skeleton className="h-[30px] w-[132px] rounded-full" />
      </span>
    );
  }

  return (
    <CardPopover
      open={open}
      onOpenChange={setOpen}
      role="dialog"
      label="Model"
      tooltip={displayName ?? label}
      // The card focuses its own list (the panel does on mount) so the arrow keys act on what the
      // card is for the moment it opens.
      onOpenAutoFocus={(event) => event.preventDefault()}
      // Escape closes an open search first, and the card on the next press.
      onEscapeKeyDown={(event) => {
        if (escapeSearch.current?.()) event.preventDefault();
      }}
      className="flex flex-col overflow-clip! p-0!"
      style={{ maxHeight: CARD_MAX }}
      trigger={
        <button
          type="button"
          aria-label="Model"
          className="flex h-8 min-w-0 items-center gap-1.5 rounded-full bg-fill-subtle px-3 text-callout text-fg hover:bg-fill data-[state=open]:bg-fill-strong"
        >
          <HarnessIcon id={harness?.id ?? "rustcode"} name={harness?.name} size={14} />
          <span className="flex h-[1lh] min-w-0 flex-wrap items-start gap-x-1.5 overflow-hidden">
            <span className="max-w-full truncate">{label}</span>
            {traits && <span className="shrink-0 whitespace-nowrap text-fg-muted">{traits}</span>}
          </span>
          {fast?.currentBool && <Zap size={12} className="shrink-0" fill="currentColor" />}
          <ChevronUp
            size={12}
            strokeWidth={2.5}
            className={cx("shrink-0 transition-transform duration-200 ease-snappy", open && "rotate-180")}
          />
        </button>
      }
    >
      <div
        style={{ maxHeight: CARD_MAX }}
        className="flex w-max min-w-[300px] max-w-[min(420px,calc(100vw-32px))] flex-col overflow-hidden"
      >
        <ModelPanel
          key={providerId}
          groups={groups}
          current={model}
          onPick={pickModel}
          keepFocus={columnFocus}
          onSearchFocus={() => {
            columnFocus.current = false;
          }}
          fieldRef={field}
          typeRef={typeInSearch}
          escapeRef={escapeSearch}
          onRefresh={engineReady ? refreshModels : undefined}
          refreshing={refreshing}
        />
        {modelReason && (
          <p className="flex shrink-0 items-start gap-1.5 px-3 pb-2 text-caption text-fg-faint">
            <Lock size={10} className="mt-[2px] shrink-0" />
            <span>{modelReason}</span>
          </p>
        )}
        <EffortSection
          model={displayName ?? label}
          levels={efforts}
          effort={effort}
          effortReason={effortReason}
          effortIsRequested={(isNew ? effective.harness : thread?.harness?.id) === "pi"}
          fast={!!fast}
          fastOn={!!fast?.currentBool}
          accounts={allAccounts}
          accountsDisabled={accountBlocked || (!!harness && !!unavailableReason(harness))}
          onEffort={pickEffort}
          onFast={(on) => thread && void setConfigOption(thread.id, "fast", on)}
          onPickAccount={pickAccount}
          onType={(char) => typeInSearch.current?.(char)}
          focusAsk={columnFocus}
          askTick={columnAsk}
        />
      </div>
    </CardPopover>
  );
}
