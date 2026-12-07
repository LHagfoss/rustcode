/**
 * How Settings › Statistics's cost table folds a harness's models: the costliest few get a row,
 * the rest wait behind one line, and a model with no list price does not get a row at all until it
 * is asked for. A model the user hid is set aside for the restore list below the table, never
 * dropped from a total.
 *
 * Pure, so the table and its tests share one answer.
 */

import type { UsageTotals } from "../acp/rustcode";
import { addCost, type CostTotals, emptyCost } from "../state/pricing";
import { addTotals, emptyTotals, type ModelTotal } from "../state/statistics";
import { modelKey } from "../state/usagePrefs";

/** How many of a harness's costliest models the table draws before folding the rest. */
export const MODELS_SHOWN = 4;

/** One harness's model rows, split by what the table does with each. */
export interface ModelFold {
  /** Priced models that get a row, costliest first. */
  shown: ModelTotal[];
  /** Priced models behind "Show N more", unless the harness is open. */
  folded: ModelTotal[];
  /** Models no price applies to: one line until the harness is open. */
  unpriced: ModelTotal[];
  /** Models the user hid: the restore list, never the table. */
  hidden: ModelTotal[];
}

export const foldModels = (
  harness: string,
  models: readonly ModelTotal[],
  hidden: ReadonlySet<string>,
  limit = MODELS_SHOWN,
): ModelFold => {
  const fold: ModelFold = { shown: [], folded: [], unpriced: [], hidden: [] };
  const priced: ModelTotal[] = [];
  for (const model of models) {
    if (hidden.has(modelKey(harness, model.model))) fold.hidden.push(model);
    else if (model.cost.usd === undefined) fold.unpriced.push(model);
    else priced.push(model);
  }
  fold.shown = priced.slice(0, limit);
  fold.folded = priced.slice(limit);
  return fold;
};

/** The rows a harness keeps behind its one line while it is closed. */
export const behindLine = (fold: ModelFold): ModelTotal[] => [...fold.folded, ...fold.unpriced];

/** Whether a harness has anything to open. */
export const hasMore = (fold: ModelFold): boolean => fold.folded.length > 0 || fold.unpriced.length > 0;

/** Several model rows as one, for the folded line's cost and token counts. */
export function sumModels(models: readonly ModelTotal[]): { totals: UsageTotals; cost: CostTotals } {
  let totals = emptyTotals();
  let cost = emptyCost();
  for (const model of models) {
    totals = addTotals(totals, model.totals);
    cost = addCost(cost, model.cost);
  }
  return { totals, cost };
}

/** The folded line's name: how many models it stands for. */
export function foldedLabel(models: readonly ModelTotal[]): string {
  const count = models.length;
  return `${count} more ${count === 1 ? "model" : "models"}`;
}
