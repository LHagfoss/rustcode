// What Settings › Statistics puts on a row's cost: the USD a harness reported,
// or, where it reported none, an estimate at API list prices. Harnesses
// disagree about what `input_tokens` holds, so a raw
// `input × rate + output × rate` overcounts cache reads (most of an agent's
// input): see the engine, where the built-in harness and Codex report cached
// input inside the prompt (`network/anthropic_messages.rs:137` adds
// `input + cached + cache_write`; `harness/codex.rs:817` takes Codex's
// `total.inputTokens` with `cachedInputTokens` a part of it), while Claude
// Code's and Pi's own logs keep cache reads and writes in fields of their own
// (`harness_usage.rs:271` and `:283`). Each harness is normalized to
// `{uncachedInput, cacheRead, cacheWrite, output}` before any rate is applied,
// and a harness whose convention is unknown yields no estimate at all.
//
// This is an estimate, not a bill, and prices are public list prices per
// million tokens, written by hand below on PRICE_DATE; there is no fetch at
// runtime, so a price change is a one-line edit here (and a new PRICE_DATE). A
// model the table lacks is priced as its own tier's closest version.
//
// Since ADR 0016 the engine works out a cost for every turn itself
// (`rustcode/engine/src/data_store/estimates.rs`) and a usage row arrives with
// it: `costOf` then uses the engine's figures as they are. The prices here cover
// what the engine does not answer: an older paired machine, and a delegate
// still running. `prices.toml` beside the engine's estimator holds the same
// table, and pricing.test.ts fails when the two differ.
//
// Pure (no React, no store), so the page and its tests share one answer.

import type { UsageCounts, UsageRow, UsageTotals } from "../acp/rustcode";
import { MODEL_ALIASES, usageModelId } from "../lib/modelNames";

/** The day the prices below were last checked against the providers' list prices. */
export const PRICE_DATE = "2026-11-20";

/** USD per million tokens. */
export interface Price {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

const price = (input: number, cacheRead: number, cacheWrite: number, output: number): Price => ({
  input,
  cacheRead,
  cacheWrite,
  output,
});

/**
 * List prices per model id, as the store records it (`turns.model`). The ids
 * marked with a harness are the aliases a harness writes instead of the full
 * model name; they are mapped below rather than priced twice.
 */
const PRICES: Record<string, Price> = {
  // Anthropic. A cache write is 1.25x the input rate (the 5-minute cache).
  "claude-fable-5-2": price(8, 0.2, 10, 40),
  "claude-fable-5-1": price(10, 1, 12.5, 50),
  "claude-fable-5": price(10, 1, 12.5, 50),
  "claude-opus-5-5": price(4, 0.2, 5, 20),
  "claude-opus-5": price(5, 0.5, 6.25, 25),
  "claude-opus-4-8": price(5, 0.5, 6.25, 25),
  "claude-sonnet-5-5": price(2, 0.1, 2.5, 10),
  "claude-sonnet-5": price(2, 0.2, 2.5, 10),
  "claude-haiku-5-5": price(0.1, 0.01, 0.125, 0.5),
  // OpenAI, as Codex and the built-in harness run them.
  "gpt-6-luna": price(0.1, 0.01, 0.125, 0.5),
  "gpt-6.1-terra": price(1, 0.05, 1.25, 5),
  "gpt-6.1-sol": price(2, 0.1, 2.5, 10),
  "gpt-6-astra": price(10, 1, 12.5, 50),
  // DeepSeek, as Pi runs it.
  "deepseek/deepseek-flash": price(0.3, 0.006, 0, 1.2),
  "deepseek/deepseek-v4-pro": price(1.32, 0.132, 0, 3.96),
  "deepseek/deepseek-v4.1-flash": price(0.3, 0.007, 0, 1.2),
  // Google, as Antigravity runs it. Implicit caching bills no cache write.
  // Gemini 4 Argon doubled on 2026-12-01; Gemini 3.8 Flash does on 2027-01-01.
  "gemini-4-neon": price(3, 0.15, 0, 15),
  "gemini-4-argon": price(4, 0.2, 0, 20),
  "gemini-3.8-flash": price(0.75, 0.075, 0, 3.75),
};

const known = (id: string): Price | undefined => PRICES[MODEL_ALIASES[id] ?? id];

/** A list price, and the model id whose published price it is. */
export interface Priced {
  price: Price;
  /** The id in the table the price came from; the row's own id when the table knows it exactly. */
  pricedAs: string;
}

/**
 * A model id split into the family and tier it belongs to (`gpt-sol`, `claude-opus`, `gemini-flash`,
 * `deepseek-flash`) and its version, so a version the table has not seen is priced as the closest
 * version of the same tier rather than as nothing. Undefined for an id with no such shape.
 */
function tierOf(id: string): { tier: string; version?: number } | undefined {
  const name = id.toLowerCase();
  const claude = /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-|$)/.exec(name);
  if (claude?.[1]) return { tier: `claude-${claude[1]}`, version: versionAfter(name, claude[0]) };
  const gpt = /^gpt[- ]?(\d+(?:\.\d+)?)(?:[- ]([a-z][a-z-]*))?/.exec(name);
  if (gpt?.[1]) return { tier: `gpt-${gpt[2] ?? ""}`, version: Number(gpt[1]) };
  const gemini = /^gemini[- ](\d+(?:\.\d+)?)[- ]([a-z][a-z-]*)/.exec(name);
  if (gemini?.[2]) return { tier: `gemini-${gemini[2]}`, version: Number(gemini[1]) };
  const deepseek = /^deepseek-(?:v(\d+(?:\.\d+)?)[- ])?([a-z][a-z.\d]*)$/.exec(name);
  if (deepseek?.[2]) return { tier: `deepseek-${deepseek[2]}`, version: Number(deepseek[1]) };
  return undefined;
}

/** The version written after a matched prefix, as `5.5` in `claude-opus-5-5`. */
function versionAfter(id: string, prefix: string): number | undefined {
  const match = /^(\d+)(?:[-.](\d{1,2}))?/.exec(id.slice(prefix.length));
  if (!match?.[1]) return undefined;
  return Number(match[2] ? `${match[1]}.${match[2]}` : match[1]);
}

/** Every priced id by the tier it belongs to, so a new version can borrow its tier's price. */
const BY_TIER = new Map<string, { id: string; version?: number }[]>();
for (const id of Object.keys(PRICES)) {
  const shape = tierOf(id.slice(id.lastIndexOf("/") + 1));
  if (!shape) continue;
  const bucket = BY_TIER.get(shape.tier) ?? [];
  bucket.push({ id, version: shape.version });
  BY_TIER.set(shape.tier, bucket);
}

/**
 * The priced id a version of a tier is closest to: the newest of that tier at or below it, else the
 * oldest above it. A tier no listed model belongs to has no answer.
 */
function nearestInTier(tier: string, version: number | undefined): string | undefined {
  const listed = BY_TIER.get(tier);
  if (!listed?.length) return undefined;
  const ranked = listed
    .map((entry) => ({ ...entry, at: entry.version ?? 0 }))
    .sort((one, other) => one.at - other.at);
  const wanted = version ?? Number.POSITIVE_INFINITY;
  const below = ranked.filter((entry) => entry.at <= wanted).pop();
  return (below ?? ranked[0])?.id;
}

/**
 * The price of a model, and which model's price it is. The table's own entry when it has one; else
 * the closest version of the same tier (`gpt-6.2-sol` at the Sol price, `claude-opus-5-6` at
 * Opus 5.5's), which the row says out loud. An id a router writes with its provider in front
 * (`openrouter/openai/gpt-6.1-sol`, `opencode/…`) is priced as the model it names; a free tier
 * (`…-free`) is never priced, and neither is a tier no listed model belongs to.
 */
export function pricedModel(model: string | undefined): Priced | undefined {
  if (!model) return undefined;
  const exact = known(model);
  if (exact) return { price: exact, pricedAs: model };
  if (model.endsWith("-free")) return undefined;
  const bare = model.slice(model.lastIndexOf("/") + 1);
  const name = bare || model;
  const own = known(name);
  if (own) return { price: own, pricedAs: name };
  const tier = tierOf(name) ?? tierOf(model);
  if (!tier) return undefined;
  const pricedAs = nearestInTier(tier.tier, tier.version);
  if (!pricedAs) return undefined;
  return { price: PRICES[pricedAs]!, pricedAs };
}

/** The price of a model, or undefined (never zero) for one neither the table nor its tier prices. */
export function priceOf(model: string | undefined): Price | undefined {
  return pricedModel(model)?.price;
}

/**
 * Whether a harness counts cached input inside `input_tokens`.
 *
 * - `inside`: the built-in harness sends `prompt_tokens` = input + cache read +
 *   cache write (`network/anthropic_messages.rs:137`), and Codex's
 *   `total.inputTokens` has `cachedInputTokens` as a part of it
 *   (`harness/codex.rs:817`);
 * - `outside`: Claude Code's and Pi's logs keep cache reads and writes in
 *   their own fields, next to an `input_tokens` that already excludes them
 *   (`harness_usage.rs:271`, `:283`), and so does Antigravity's ACP `usage`
 *   (`inputTokens` beside `cachedReadTokens`, `harness/acp_child.rs:110`):
 *   its recorded turns often cache more than their whole input.
 *
 * A harness not listed here records turns whose meaning this page cannot
 * establish (Gemini CLI's convention is unchecked, and OpenCode reports no
 * token totals of its own), so it is never priced.
 */
const CACHE_INSIDE: Record<string, boolean> = {
  rustcode: true,
  codex: true,
  "claude-code": false,
  pi: false,
  antigravity: false,
};

/** The four counts a price applies to, once a harness's own convention is undone. */
export interface Normalized {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/**
 * A harness's recorded counts as uncached input, cache read, cache write and
 * output. Undefined when the harness's convention is unknown, or when the
 * counts needed to undo it are missing: `input_tokens` that may hold cached
 * input cannot be split without the cached count, and a guessed zero would be
 * a made-up number. Output is required for the same reason: charging nothing
 * for the reply understates every row that did not report it.
 *
 * Cache read and cache write are 0 where a harness keeps them outside
 * `input_tokens` and a row reported none (the tokens are then simply absent
 * from the estimate, which the row's * already says).
 */
export function normalize(harness: string, counts: UsageCounts): Normalized | undefined {
  const inside = CACHE_INSIDE[harness];
  if (inside === undefined || counts.input === undefined) return undefined;
  if (counts.output === undefined) return undefined;
  if (inside) {
    // Codex and the built-in harness never record a cache write, so it is 0
    // here; any cache-write tokens the provider counted stay in the input
    // remainder and are priced at the input rate.
    const cacheRead = counts.cached;
    if (cacheRead === undefined) return undefined;
    const cacheWrite = counts.cacheWrite ?? 0;
    return {
      uncachedInput: Math.max(0, counts.input - cacheRead - cacheWrite),
      cacheRead,
      cacheWrite,
      output: counts.output,
    };
  }
  return {
    uncachedInput: counts.input,
    cacheRead: counts.cached ?? 0,
    cacheWrite: counts.cacheWrite ?? 0,
    output: counts.output,
  };
}

/**
 * What a row's tokens would cost at list prices, in USD, or undefined when it
 * cannot be estimated: an unknown harness, an unknown model, or a count the
 * normalization needs that no turn reported. Never a raw `input_tokens`: the
 * normalized counts are the only ones priced.
 */
export function estimateUsd(
  harness: string,
  model: string | undefined,
  counts: UsageCounts,
): number | undefined {
  return estimate(harness, model, counts)?.usd;
}

/** A row's estimate and the model whose list price it used. */
export interface Estimate {
  usd: number;
  /** The priced id the rate came from, so a row can say when it is not the row's own model. */
  pricedAs: string;
}

/** What a row's tokens would cost at list prices, with the model that price is for. */
export function estimate(
  harness: string,
  model: string | undefined,
  counts: UsageCounts,
): Estimate | undefined {
  const priced = pricedModel(usageModelId(harness, model));
  if (!priced) return undefined;
  const tokens = normalize(harness, counts);
  if (!tokens) return undefined;
  const { price } = priced;
  return {
    pricedAs: priced.pricedAs,
    usd:
      (tokens.uncachedInput * price.input +
        tokens.cacheRead * price.cacheRead +
        tokens.cacheWrite * price.cacheWrite +
        tokens.output * price.output) /
      1_000_000,
  };
}

/** Where a row's cost came from: the harness's own number, a list price, or neither. */
export type CostSource = "reported" | "estimated" | "unknown";

/** A row's best known cost, and which number it is. */
export interface BestCost {
  /** The reported cost, else the estimate; absent when the row has neither. */
  usd?: number;
  source: CostSource;
}

/** A row as the cost functions need it: its counts, its reported cost and its turns. */
export interface CostInput {
  harness: string;
  model?: string;
  totals: UsageCounts & {
    /** The USD the harness reported. Never a price RustCode computed. */
    cost?: number;
    turns: number;
    /** Turns that reported no cost, when the row knows it (a usage total does). */
    turnsWithoutCost?: number;
  } & Partial<
      Pick<
        UsageTotals,
        "bestCost" | "reportedCost" | "rebuiltCost" | "estimatedCost" | "roughCost" | "turnsWithoutBestCost"
      >
    >;
}

/**
 * A row's best known cost: the USD its harness reported when it reported one,
 * otherwise its list-price estimate, otherwise nothing. A reported number is
 * never corrected or replaced by an estimate.
 */
export function bestCost(row: CostInput): BestCost {
  if (row.totals.cost !== undefined) return { usd: row.totals.cost, source: "reported" };
  const priced = estimate(row.harness, row.model, row.totals);
  if (!priced) return { source: "unknown" };
  return { usd: priced.usd, source: "estimated" };
}

/** What a set of rows costs: each row's best known number, split by where it came from. */
export interface CostTotals {
  /** The sum of each row's best known cost; absent when no row has one. */
  usd?: number;
  /** The reported part of `usd`. */
  reportedUsd?: number;
  /** The part worked out from a harness's running session totals. */
  rebuiltUsd?: number;
  /** The part priced from tokens at list prices. */
  estimatedUsd?: number;
  /** The part guessed from what similar turns cost. */
  roughUsd?: number;
  /** Turns with no cost known: a row with neither a reported cost nor a price, and the turns of a reported row that reported no cost. */
  unknownTurns: number;
}

/** No rows yet: nothing known, and nothing left out. */
export function emptyCost(): CostTotals {
  return { unknownTurns: 0 };
}

const addOptional = (one?: number, other?: number): number | undefined =>
  one === undefined && other === undefined ? undefined : (one ?? 0) + (other ?? 0);

/** Two costs added, each part only when at least one side has it. */
export function addCost(one: CostTotals, other: CostTotals): CostTotals {
  return {
    usd: addOptional(one.usd, other.usd),
    reportedUsd: addOptional(one.reportedUsd, other.reportedUsd),
    rebuiltUsd: addOptional(one.rebuiltUsd, other.rebuiltUsd),
    estimatedUsd: addOptional(one.estimatedUsd, other.estimatedUsd),
    roughUsd: addOptional(one.roughUsd, other.roughUsd),
    unknownTurns: one.unknownTurns + other.unknownTurns,
  };
}

/** Whether any part of a cost is not a harness's own number: what `≈` says. */
export function isApproximate(cost: CostTotals): boolean {
  return cost.rebuiltUsd !== undefined || cost.estimatedUsd !== undefined || cost.roughUsd !== undefined;
}

const unlessZero = (usd: number | undefined): number | undefined => usd || undefined;

/** One row's best known cost as a roll-up, so rows and sums share a shape. */
export function costOf(row: CostInput): CostTotals {
  if (row.totals.turnsWithoutBestCost !== undefined) {
    return {
      usd: row.totals.bestCost,
      reportedUsd: row.totals.reportedCost,
      rebuiltUsd: unlessZero(row.totals.rebuiltCost),
      estimatedUsd: unlessZero(row.totals.estimatedCost),
      roughUsd: unlessZero(row.totals.roughCost),
      unknownTurns: row.totals.turnsWithoutBestCost,
    };
  }
  const best = bestCost(row);
  if (best.source === "reported") {
    // The row's total is the harness's number, but a turn that reported none
    // of its own is still not known individually: count it rather than call it
    // zero, or drop it from the headline.
    return { usd: best.usd, reportedUsd: best.usd, unknownTurns: row.totals.turnsWithoutCost ?? 0 };
  }
  if (best.source === "estimated") {
    // The estimate prices every turn in the row, so none is left unknown.
    return { usd: best.usd, estimatedUsd: best.usd, unknownTurns: 0 };
  }
  return { unknownTurns: row.totals.turns };
}

/** A usage report's model rows (`groupBy: "model"`), each its reported cost or its estimate. */
export function costOfRows(rows: readonly UsageRow[]): CostTotals {
  return rollUpCosts(rows.map((row) => ({ harness: row.harness, model: row.model, totals: row })));
}

/** A total as a figure: `≈` when any part of it is an estimate. */
export function formatBestCost(cost: CostTotals): string {
  if (cost.usd === undefined) return "unknown";
  return `${isApproximate(cost) ? "≈" : ""}${formatCost(cost.usd)}`;
}

/**
 * A report's cost, model row by model row: each row contributes its reported
 * cost or its estimate, never both, and the turns a row cannot put a number on
 * are counted instead of being shown as $0.
 */
export function rollUpCosts(rows: readonly CostInput[]): CostTotals {
  let total = emptyCost();
  for (const row of rows) total = addCost(total, costOf(row));
  return total;
}

/** A USD amount as the page shows it; `<$0.01` for a tiny nonzero cost. */
export function formatCost(cost: number | undefined): string {
  if (cost === undefined) return "unknown";
  if (cost > 0 && cost < 0.01) return "<$0.01";
  return `$${cost.toFixed(2)}`;
}

/** A thread row's second line: which number its cost is, and the turns it leaves unknown. */
export function costLine(cost: CostTotals): string {
  const unknown =
    cost.unknownTurns > 0
      ? `, ${cost.unknownTurns} ${cost.unknownTurns === 1 ? "turn" : "turns"} unknown`
      : "";
  if (cost.usd === undefined) return "cost unknown";
  if (!isApproximate(cost)) {
    return `${formatCost(cost.usd)}${cost.reportedUsd !== undefined ? " reported" : ""}${unknown}`;
  }
  if (!cost.reportedUsd) return `≈${formatCost(cost.usd)} estimated${unknown}`;
  return `≈${formatCost(cost.usd)}, part estimated${unknown}`;
}
