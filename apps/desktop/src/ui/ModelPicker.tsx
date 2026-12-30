// The composer's model pill: the model and, beside its name, its effort. It opens one card for
// everything the pill says: a rail of harness icons on the left (the current harness first), the
// browsed harness's models in the middle (a search over them, the current one checked; typing
// searches every harness), and on the right the current model's effort levels, Fast mode and the
// harness's logins with what is left of each plan. Nothing switches between a model step and an
// effort step: picking a model keeps the card open and moves the keyboard to its levels. The card
// is as tall as the longest list it can show, up to the room the window has, and only the lists
// scroll. What the thread's harness cannot do is greyed out with the reason, from capability flags.

import { lazy, Suspense, useEffect, useRef, useState, type WheelEvent } from "react";
import { harnessPlanKey, leftPercent } from "../acp/rustcode";
import {
  type ConfigOption,
  effortLabel,
  type Harness,
  type HarnessAccount,
  type HarnessModel,
  modelName,
} from "../acp/types";
import { type ModelRef, readModelHistory } from "../lib/modelHistory";
import { bareModelId, modelTitle, usageModelId, withoutProviderTag } from "../lib/modelNames";
import {
  concreteModels,
  controlDisabledReason,
  defaultEffort,
  firstModel,
  listedModel,
  normalizeDefault,
  pickerStatus,
  rememberedEffort,
  selectOption,
  unavailableReason,
} from "../state/harness";
import { accountDisplayName, accountSignedOut, newThreadAccountOn } from "../state/logins";
import { priorityWindow } from "../state/planUsage";
import {
  type CachedPlan,
  effortMemory,
  ensureCodexFastMode,
  ensureHarnessModels,
  harnessesOn,
  lastAccountFor,
  loadMachineHarnesses,
  type NewThreadChoice,
  newThreadChoice,
  openSettings,
  pickNewThreadAccount,
  pickNewThreadChoice,
  refreshAllHarnessModels,
  refreshHarnesses,
  setConfigOption,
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
import { ChevronDown, UserRound, Zap } from "./icons";
import { AnimatedSwapIcon, AnimatedSwapText, EFFORT_TRANSITION, MotionRoot } from "./motion";
import { cx, Skeleton } from "./primitives";

const CustomModels = lazy(() => import("./CustomModels").then((m) => ({ default: m.CustomModels })));
const loadModelPickerBody = () => import("./ModelPickerBody");
const ModelPickerBody = lazy(() => loadModelPickerBody().then((m) => ({ default: m.ModelPickerBody })));
const EffortPickerBody = lazy(() => loadModelPickerBody().then((m) => ({ default: m.EffortPickerBody })));
const AccountPickerBody = lazy(() => loadModelPickerBody().then((m) => ({ default: m.AccountPickerBody })));

export interface Choice {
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
export const CARD_MAX = "min(320px, calc(var(--radix-popper-available-height, 320px) - 16px))";

/** The reason note under a list that cannot be changed: its 14px line, 16px of padding, a 1px rule. */
const NOTE_PX = 31;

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
  /** What is left of the login's limiting plan window, in percent, when a plan read has it. */
  left?: number | null;
}

/**
 * What is left of a login's plan, in percent: an exhausted window first, then the shortest, read from the plan cache the
 * composer's meter reads. Null when no plan was read for it (or the login is gone).
 */
export function accountLeft(
  cache: Record<string, CachedPlan>,
  harness: string,
  account: string | null | undefined,
): number | null {
  if (account === undefined) return null;
  const { plan } = shownPlan(undefined, cache[harnessPlanKey(harness, account)]);
  const window = plan ? priorityWindow(plan) : undefined;
  return window ? leftPercent(window) : null;
}

export { accountDisplayName };

/** A harness's logins, only when there is a choice to make between them. */
export function shownAccounts(chips: AccountChip[]): AccountChip[] {
  return chips.length > 1 ? chips : [];
}

/** Tooltip for the composer's account picker button. */
export function accountTooltip(accounts: AccountChip[]): string {
  const selected = accounts.find((chip) => chip.selected);
  if (!selected) return "Account";
  if (selected.signedOut) return `Account: ${selected.name} · Signed out`;
  if (selected.left != null) return `Account: ${selected.name} · ${selected.left}% left`;
  return `Account: ${selected.name}`;
}

function catalogModelName(model: Choice): string {
  return (model.name || model.value).trim().replace(/\s+/g, " ") || model.value;
}

/** Clean up known ids while respecting model names supplied by the catalog. */
export function modelDisplayName(model: Choice): string {
  const name = catalogModelName(model);
  return name === model.value ? (modelName(name) ?? name) : modelTitle(withoutProviderTag(name, model.value));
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
 * to pick. Such a pair stays two rows, which `repeatedModelNames` marks so the row names the
 * provider it comes through.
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

/** One harness's models in the list, with what the list needs to offer them. */
export interface ModelGroup {
  harness: Harness;
  accounts?: AccountChip[];
  accountName?: string;
  accountsLocked?: boolean;
  /** Why none of them can be chosen now: not installed, or a running turn keeps its harness. */
  blocked?: string;
  models: Choice[];
}

/**
 * What the effort pill reads: the level the model runs at, else Fast mode, else nothing, and then
 * there is no pill. A harness that sets its own effort names no level.
 */
export function traitsLabel({
  levels,
  effort,
  effortReason,
  fast,
}: {
  levels: string[];
  effort?: string | null;
  effortReason?: string;
  fast: boolean;
}): string | null {
  if (!effortReason && levels.length > 0 && effort) return effortLabel(effort);
  return fast ? "Fast mode" : null;
}

/** A model row's height, the search row's and the list's padding, as the card draws them. */
const ROW_PX = 28;
const LIST_CHROME_PX = 44;
/** Floor height for the compact model list so short harnesses still feel balanced. */
const PANEL_MIN_PX = 200;
/** A rail button (`size-8`) and the gap under it, and the rail's own padding. */
const RAIL_ITEM_PX = 34;
const RAIL_CHROME_PX = 12;

/**
 * The card's floor: as tall as the longest harness's list (or the rail, when it is longer),
 * so moving along the rail never makes the card jump. `CARD_MAX` still caps it to
 * the window's room.
 */
export function panelHeight(groups: { models: unknown[] }[]): number {
  const rows = Math.max(1, ...groups.map((group) => group.models.length));
  return Math.max(
    LIST_CHROME_PX + rows * ROW_PX,
    RAIL_CHROME_PX + groups.length * RAIL_ITEM_PX,
    PANEL_MIN_PX,
  );
}

export function pickerPlacement(pane: Element | null) {
  return {
    side: "top" as const,
    collisionBoundary: pane ?? undefined,
    avoidCollisions: true,
  };
}

export function pillLabel(model?: string | null): string {
  if (!model || model === "default") return "Model";
  return bareModelId(model);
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

function ModelChevron() {
  return (
    <span
      aria-hidden
      className="-ml-1.5 inline-flex w-0 shrink-0 items-center justify-center overflow-hidden text-fg-muted opacity-0 transition-all duration-150 ease-out group-hover:ml-0 group-hover:w-3 group-hover:opacity-100 group-focus-visible:ml-0 group-focus-visible:w-3 group-focus-visible:opacity-100 group-data-[state=open]:ml-0 group-data-[state=open]:w-3 group-data-[state=open]:rotate-180 group-data-[state=open]:opacity-100"
    >
      <ChevronDown size={12} />
    </span>
  );
}

export function effortWriteQueue() {
  let pending = Promise.resolve();
  return (write: () => Promise<void>) => {
    const request = pending.then(write);
    pending = request.catch(() => {});
    return request;
  };
}

function usePickerWheel() {
  const last = useRef(-Infinity);
  return (event: WheelEvent<HTMLButtonElement>) => {
    const { deltaX, deltaY, ctrlKey, timeStamp } = event;
    if (ctrlKey || Math.abs(deltaY) <= Math.abs(deltaX)) return 0;
    const elapsed = timeStamp - last.current;
    last.current = timeStamp;
    if (event.deltaMode === 0 && Math.abs(deltaY) < 80 && elapsed < 150) return 0;
    return Math.sign(deltaY);
  };
}

function cycle<T>(items: T[], index: number, step: number) {
  if (index < 0) return step > 0 ? items[0] : items.at(-1);
  return items[(index + step + items.length) % items.length];
}

export function latestRows(groups: ModelGroup[], recents: ModelRef[]) {
  return recents.flatMap((choice) => {
    const group = groups.find((g) => g.harness.id === choice.harness);
    const model = group?.models.find((m) => m.value === choice.model);
    return group && model ? [{ group, model }] : [];
  });
}

function wheelModel(groups: ModelGroup[], provider: string, value: string | null | undefined, step: number) {
  const choices = latestRows(groups, readModelHistory("recents")).filter(({ group }) => !group.blocked);
  const current = groups.find((g) => g.harness.id === provider && !g.blocked);
  if (choices.length < 2 && current) {
    const first = choices[0]?.model;
    for (const model of current.models) {
      if (model !== first) choices.push({ group: current, model });
    }
  }
  const index = choices.findIndex((row) => row.group === current && row.model.value === value);
  const next = cycle(choices, index, step);
  return next === choices[index] ? undefined : next;
}

export function ModelPicker({ thread, className }: { thread?: ThreadState; className?: string }) {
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
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const [effortTrigger, setEffortTrigger] = useState<HTMLButtonElement | null>(null);
  const [accountTrigger, setAccountTrigger] = useState<HTMLButtonElement | null>(null);
  const [addingModel, setAddingModel] = useState(false);
  const [open, setOpenState] = useState(false);
  const [effortOpen, setEffortOpenState] = useState(false);
  const [accountOpen, setAccountOpenState] = useState(false);
  const [previewEffort, setPreviewEffort] = useState<string | null>(null);
  const field = useRef<HTMLInputElement | null>(null);
  const setOpen = (next: boolean) => {
    if (next) {
      setEffortOpenState(false);
      setAccountOpenState(false);
      setPreviewEffort(null);
    }
    setOpenState(next);
  };
  const setEffortOpen = (next: boolean) => {
    if (next) {
      setOpenState(false);
      setAccountOpenState(false);
    } else setPreviewEffort(null);
    setEffortOpenState(next);
  };
  const setAccountOpen = (next: boolean) => {
    if (next) {
      setOpenState(false);
      setEffortOpenState(false);
      setPreviewEffort(null);
    }
    setAccountOpenState(next);
  };
  const ask = useApp((s) => s.modelPickerAsk);
  const seenAsk = useRef(ask);
  useEffect(() => {
    if (!ask || ask === seenAsk.current) return;
    seenAsk.current = ask;
    const next = !ask.toggle || !open;
    if (next) {
      setEffortOpenState(false);
      setAccountOpenState(false);
    }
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
  const accountBlocked = (!isNew && isRunning(thread)) || (!!harness && !!unavailableReason(harness));
  // What is left of each login's plan: this computer's plan read, which a paired machine's logins
  // have no part in.
  const planCache = useApp((s) => (host ? NO_PLANS : s.planCache));
  const engineReady = useApp((s) => (host ? s.connectedHosts.includes(host) : s.engine.phase === "ready"));

  const { models, efforts, model, effort } = pickerModels(thread, harness, effective, knownConfig);
  const checkFast = isNew && effortOpen && engineReady && harness?.id === "codex" && !pickerStatus(harness);
  useEffect(() => {
    if (checkFast) void ensureCodexFastMode(host);
  }, [checkFast, host]);
  const fastOption = thread?.configOptions.find((o) => o.id === "fast" && o.type === "boolean");
  const newThreadModel =
    isNew && harness ? listedModel(harness.id, concreteModels(harness.id, harness.models), model) : undefined;
  const fastAvailable = thread ? !!fastOption : !!newThreadModel?.fast;
  const fastOn = thread ? !!fastOption?.currentBool : !!(newThreadModel?.fast && effective.fast);
  const harnessName = harness?.name ?? "This harness";
  const effortReason = controlDisabledReason("effort", caps, harnessName);

  const setChoice = (next: Partial<NewThreadChoice>) => {
    const merged = { ...effective, model: model ?? null, effort: effort ?? null, ...next };
    pickNewThreadChoice(harnesses ? normalizeDefault(harnesses, merged) : merged, host);
  };
  const modelStep = usePickerWheel();
  const effortStep = usePickerWheel();
  const accountStep = usePickerWheel();
  const effortQueue = useRef(effortWriteQueue());
  const pickEffort = (value: string) => {
    if (!thread) {
      setChoice({ effort: value });
      return Promise.resolve();
    }
    return effortQueue.current(() => setConfigOption(thread.id, "effort", value));
  };
  const setFast = (on: boolean) => {
    if (thread) void setConfigOption(thread.id, "fast", on);
    else setChoice({ fast: on || undefined });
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
      name: accountDisplayName(a.name),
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

  const allAccounts = harness ? accountChips(harness) : [];
  const accountRows = shownAccounts(allAccounts);
  const selectedAccountName = allAccounts.find((chip) => chip.selected)?.name;

  const providerId = isNew ? effective.harness : (harness?.id ?? "rustcode");
  const modelGroups = (): ModelGroup[] => {
    // The harnesses worth listing: RustCode turned off in Settings › Harnesses leaves the list unless
    // the thread is on it already.
    const providers = (harnesses?.harnesses ?? []).filter(
      (h) => !h.builtin || h.enabled || h.id === providerId,
    );
    const canSwitch = isNew || !isRunning(thread);
    // The current harness first, then the rest in the order Settings lists them.
    const ordered = [
      ...providers.filter((h) => h.id === providerId),
      ...providers.filter((h) => h.id !== providerId),
    ];
    return ordered.map((h) => {
      const isCurrent = h.id === providerId;
      const listed = isCurrent
        ? models
        : concreteModels(h.id, h.models).map((m) => ({ value: m.id, name: m.name }));
      const defaultAccount =
        isCurrent || !h.accounts?.length ? account : newThreadAccountOn(h, lastAccountFor(h.id), signedOut);

      return {
        harness: h,
        accounts: (h.accounts ?? []).map((a) => ({
          id: a.id,
          name: accountDisplayName(a.name),
          selected: isCurrent && a.id === account,
          signedOut: a.auth === "needs_login" || accountSignedOut(h.id, a.id, signedOut),
        })),
        accountName: isCurrent
          ? selectedAccountName
          : accountDisplayName(h.accounts?.find((a) => a.id === defaultAccount)?.name ?? "") || undefined,
        accountsLocked: !canSwitch,
        blocked: pickerStatus(h) ?? (isCurrent || canSwitch ? undefined : "Stop the turn to switch"),
        // One row per model: the model this thread runs, else the one its last pick was, is the row a
        // name shared by two ids keeps.
        models: dedupeModels(listed, isCurrent ? model : (h.last?.model ?? null)),
      };
    });
  };
  const groups = open ? modelGroups() : [];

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
  const pickModel = (group: ModelGroup, value: string, preview: boolean, login?: AccountChip) => {
    if (group.blocked || (login && (login.signedOut || (group.accountsLocked && !login.selected)))) return;
    // The level the model was last left on, so picking it again returns to that level; a level
    // its list no longer offers is left to the model's default (`clampEffort`).
    const entry = group.harness.models.find((m) => m.id === value);
    const remembered = rememberedEffort(effortMemory(), group.harness.id, value);
    const levels = orderEfforts(entry?.efforts ?? []);
    const same = group.harness.id === providerId;
    const switchLogin = typeof login?.id === "string" && !login.selected;
    if (same && !switchLogin) {
      if (thread) void writeModelPick(thread.id, modelThreadWrites(entry, value, effort, remembered, true));
      else {
        // A harness that lists no levels for the model keeps the effort it had.
        const next = clampEffort(entry, levels, effort, remembered);
        setChoice(levels.length ? { model: value, effort: next } : { model: value });
      }
      return;
    }
    const targetAccount =
      login?.id ?? newThreadAccountOn(group.harness, lastAccountFor(group.harness.id), signedOut);
    const nextEffort = clampEffort(
      entry,
      levels,
      same ? effort : null,
      same && value === model ? effort : remembered,
    );
    if (isNew) {
      setChoice({
        harness: group.harness.id,
        model: value,
        effort: same && !levels.length ? (effort ?? null) : nextEffort,
      });
      pickNewThreadAccount(targetAccount, host);
    } else if (thread) {
      if (!preview) {
        void switchThreadHarness(thread.id, group.harness.id, targetAccount, {
          model: value,
          effort: nextEffort || undefined,
        });
        return;
      }
      void loadModelPickerBody().then(({ previewSwitch }) =>
        previewSwitch(
          thread.id,
          group.harness.id,
          group.harness.name,
          targetAccount,
          value,
          nextEffort || undefined,
        ),
      );
    }
  };

  // A catalog name is shown as it is; a bare id reads without its `provider/` prefix.
  const catalogName = models.find((item) => item.value === model)?.name;
  const displayName =
    catalogName && catalogName !== model
      ? modelTitle(withoutProviderTag(catalogName, model ?? undefined))
      : modelName(usageModelId(providerId, model ?? undefined));
  const label = pillLabel(displayName);
  // Why the current harness's model is not this card's to change (one that picks its own).
  const modelReason = controlDisabledReason("model", caps, harnessName);
  const shownEffort = previewEffort ?? effort;
  const effortIdx = shownEffort ? efforts.indexOf(shownEffort) : -1;
  const prevEffortIdx = useRef(effortIdx);
  const effortDir = useRef(1);
  if (effortIdx !== prevEffortIdx.current) {
    if (effortIdx >= 0 && prevEffortIdx.current >= 0) {
      effortDir.current = effortIdx > prevEffortIdx.current ? 1 : -1;
    }
    prevEffortIdx.current = effortIdx;
  }
  const traits = traitsLabel({
    levels: efforts,
    effort: shownEffort,
    effortReason,
    fast: fastAvailable,
  });

  // Nothing to show until the engine lists harnesses (or the thread its options): a placeholder pill.
  if (!harnesses && !thread?.configOptions.length) {
    return (
      <span role="status" aria-label="Loading models" className="flex h-8 items-center gap-1">
        <Skeleton className="h-4 w-28 rounded-full" />
        <Skeleton className="h-4 w-14 rounded-full" />
      </span>
    );
  }

  const cardMax = modelReason ? `calc(${CARD_MAX} - ${NOTE_PX}px)` : CARD_MAX;
  const effortTriggerLabel = traits;
  const hasTraits = effortTriggerLabel !== null;
  const iconId = harness?.id ?? "rustcode";
  return (
    <MotionRoot>
      {addingModel && (
        <Suspense fallback={null}>
          <CustomModels initial={iconId} onClose={() => setAddingModel(false)} />
        </Suspense>
      )}
      <div className={cx("flex min-w-0 items-center", className)}>
        <CardPopover
          {...pickerPlacement(trigger?.closest("main") ?? null)}
          anchorToTrigger
          open={open}
          onOpenChange={setOpen}
          role="dialog"
          label="Model"
          tooltip={displayName ?? label}
          onOpenAutoFocus={(event) => event.preventDefault()}
          className="rc-model-picker flex flex-col overflow-clip! p-0!"
          style={{ maxHeight: CARD_MAX, maxWidth: "var(--radix-popper-available-width)" }}
          trigger={
            <button
              type="button"
              ref={setTrigger}
              aria-label="Model"
              onWheel={(event) => {
                const step = modelStep(event);
                if (!step || modelReason) return;
                const next = wheelModel(open ? groups : modelGroups(), providerId, model, step);
                if (next) pickModel(next.group, next.model.value, false);
              }}
              onPointerEnter={() => void loadModelPickerBody()}
              onFocus={() => void loadModelPickerBody()}
              className={cx(
                "group flex h-8 min-w-0 items-center gap-1.5 rounded-full pl-2 font-medium text-callout text-fg/80 hover:bg-fill hover:text-fg data-[state=open]:bg-fill-strong data-[state=open]:text-fg",
                hasTraits
                  ? "pr-0.5 transition-[padding-right] duration-150 ease-out hover:pr-1.5 focus-visible:pr-1.5 data-[state=open]:pr-1.5 motion-reduce:transition-none"
                  : "pr-1.5",
              )}
            >
              <span className="relative inline-flex shrink-0">
                <AnimatedSwapIcon activeKey={iconId} className="size-4">
                  <HarnessIcon id={iconId} name={harness?.name} size={16} />
                </AnimatedSwapIcon>
                {fastOn && (
                  <span
                    aria-hidden
                    className="absolute -top-1.5 -right-2 inline-flex items-center justify-center rounded-full bg-surface-2 shadow-[0_0_0_1.5px_var(--rc-surface-2)]"
                  >
                    <Zap size={10} className="text-accent" fill="currentColor" />
                  </span>
                )}
              </span>
              <AnimatedSwapText
                value={label}
                transition={EFFORT_TRANSITION}
                className="min-w-0 max-w-full"
                textClassName="truncate"
              />
              <ModelChevron />
            </button>
          }
        >
          {open && (
            <Suspense fallback={null}>
              <ModelPickerBody
                cardMax={cardMax}
                providerId={providerId}
                groups={groups}
                model={model}
                pickModel={(...args) => {
                  setOpen(false);
                  pickModel(...args);
                }}
                field={field}
                refreshModels={engineReady ? refreshModels : undefined}
                refreshing={refreshing}
                modelReason={modelReason}
                onAddModel={
                  !host && engineReady
                    ? () => {
                        setOpen(false);
                        setAddingModel(true);
                      }
                    : undefined
                }
                onAddHarness={() => {
                  setOpen(false);
                  openSettings("agents");
                }}
              />
            </Suspense>
          )}
        </CardPopover>
        {hasTraits && effortTriggerLabel && (
          <CardPopover
            {...pickerPlacement(effortTrigger?.closest("main") ?? null)}
            anchorToTrigger
            open={effortOpen}
            onOpenChange={setEffortOpen}
            role="dialog"
            label="Effort"
            tooltip={`Effort: ${effortTriggerLabel}`}
            className="rc-model-picker flex flex-col overflow-clip! p-0!"
            style={{ maxHeight: CARD_MAX, maxWidth: "var(--radix-popper-available-width)" }}
            trigger={
              <button
                type="button"
                ref={setEffortTrigger}
                aria-label="Effort"
                onWheel={(event) => {
                  const step = effortStep(event);
                  if (!step || effortReason || efforts.length < 2) return;
                  const next = efforts[effortIdx - step];
                  if (next) void pickEffort(next);
                }}
                onPointerEnter={() => void loadModelPickerBody()}
                onFocus={() => void loadModelPickerBody()}
                className="group flex h-8 shrink-0 items-center gap-1 rounded-full pr-2 pl-1 font-medium text-callout text-fg-muted transition-[padding-left] duration-150 ease-out hover:bg-fill hover:pl-[9px] hover:text-fg focus-visible:pl-[9px] data-[state=open]:bg-fill-strong data-[state=open]:pl-[9px] data-[state=open]:text-fg motion-reduce:transition-none"
              >
                <AnimatedSwapText
                  value={effortTriggerLabel}
                  direction={effortDir.current}
                  wheel
                  textClassName="whitespace-nowrap"
                />
                <ChevronDown
                  size={12}
                  className="shrink-0 transition-transform duration-150 ease-out group-data-[state=open]:rotate-180 motion-reduce:transition-none"
                />
              </button>
            }
          >
            {effortOpen && (
              <Suspense fallback={null}>
                <EffortPickerBody
                  model={displayName ?? label}
                  levels={efforts}
                  effort={effort}
                  effortReason={effortReason}
                  effortIsRequested={
                    harness?.models.find((m) => m.id === model)?.efforts_unknown ||
                    (isNew ? effective.harness : thread?.harness?.id) === "pi"
                  }
                  fast={fastAvailable}
                  fastOn={fastOn}
                  onEffort={pickEffort}
                  onPreviewEffort={setPreviewEffort}
                  onFast={setFast}
                />
              </Suspense>
            )}
          </CardPopover>
        )}
        {accountRows.length > 0 && (
          <CardPopover
            {...pickerPlacement(accountTrigger?.closest("main") ?? null)}
            anchorToTrigger
            open={accountOpen}
            onOpenChange={setAccountOpen}
            role="menu"
            label="Account"
            tooltip={accountTooltip(accountRows)}
            className="rc-model-picker flex flex-col overflow-clip! p-0!"
            style={{ maxHeight: CARD_MAX, maxWidth: "var(--radix-popper-available-width)" }}
            trigger={
              <button
                type="button"
                ref={setAccountTrigger}
                aria-label="Account"
                aria-description={selectedAccountName}
                onWheel={(event) => {
                  const step = accountStep(event);
                  if (!step || accountBlocked) return;
                  const available = accountRows.filter((chip) => !chip.signedOut && !chip.gone);
                  const next = cycle(
                    available,
                    available.findIndex((chip) => chip.selected),
                    step,
                  );
                  if (next && !next.selected && next.id !== undefined) pickAccount(next.id);
                }}
                onPointerEnter={() => void loadModelPickerBody()}
                onFocus={() => void loadModelPickerBody()}
                className="flex size-8 shrink-0 rc-icon-button data-[state=open]:bg-fill-strong data-[state=open]:text-fg"
              >
                <UserRound size={16} />
              </button>
            }
          >
            {accountOpen && (
              <Suspense fallback={null}>
                <AccountPickerBody
                  accounts={accountRows}
                  accountsDisabled={accountBlocked}
                  onPickAccount={pickAccount}
                />
              </Suspense>
            )}
          </CardPopover>
        )}
      </div>
    </MotionRoot>
  );
}
