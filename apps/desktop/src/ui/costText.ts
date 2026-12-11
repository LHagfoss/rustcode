/**
 * How a cost reads on Settings › Statistics: the headline value, the line under it, the exact
 * breakdown on hover, and the token totals beside it. One place, so the tiles, the cost table and
 * the thread rows cannot word the same number two ways.
 */

import { count } from "../lib/plural";
import { type CostTotals, formatBestCost, formatCost, isApproximate, PRICE_DATE } from "../state/pricing";
import { formatTokens as compactTokens } from "../state/thread";

/** A headcount as the page writes it, or an em dash when the harness reported none. */
export function tokensLabel(number: number | undefined): string {
  return number === undefined ? "—" : compactTokens(number);
}

/** A USD amount to four places, for a tooltip that should not round. */
export const exactUsd = (usd: number): string => `$${usd.toFixed(4)}`;

/** A total's headline: ≈ when any part is worked out, `unknown` when nothing is known. */
export const costValue = formatBestCost;

/** One part of a cost: how much of it, what to call it, and how it was worked out. */
export interface CostPart {
  usd: number;
  name: string;
  how: string;
}

/** A cost by where each part came from, surest first; a part the cost does not have is left out. */
export function costParts(cost: CostTotals): CostPart[] {
  const part = (usd: number | undefined, name: string, how: string): CostPart[] =>
    usd === undefined ? [] : [{ usd, name, how }];
  return [
    ...part(cost.reportedUsd, "reported", "The harness said what it cost."),
    ...part(cost.rebuiltUsd, "rebuilt", "The difference between two session totals."),
    ...part(
      cost.estimatedUsd,
      "estimated",
      `The recorded tokens at API list prices (${PRICE_DATE}). A subscription bills differently.`,
    ),
    ...part(cost.roughUsd, "rough", "No usable token counts, so priced like similar turns."),
  ];
}

const unknownTurns = (cost: CostTotals): string =>
  cost.unknownTurns > 0 ? `${count(cost.unknownTurns, "turn")} unknown` : "";

/** A cost in one line: what was reported, what was worked out, and what the total leaves out. */
export function costNote(cost: CostTotals): string {
  if (cost.usd === undefined) return unknownTurns(cost) || "nothing reported or priced";
  const worked = cost.usd - (cost.reportedUsd ?? 0);
  const parts = [
    cost.reportedUsd !== undefined ? `${formatCost(cost.reportedUsd)} reported` : "",
    isApproximate(cost) ? `${formatCost(worked)} estimated` : "",
    unknownTurns(cost),
  ].filter(Boolean);
  return parts.join(" · ") || "nothing spent";
}

/** A cost's exact parts, for a tooltip. */
export function costTotalsTitle(cost: CostTotals): string {
  if (cost.usd === undefined) return "No reported cost or applicable list price";
  const parts = costParts(cost).map((part) => `${exactUsd(part.usd)} ${part.name}`);
  const left = unknownTurns(cost);
  return `${exactUsd(cost.usd)} USD${parts.length ? `: ${parts.join(" + ")}` : ""}${left ? `; ${left}` : ""}`;
}

/** The exact parts, and the caveat that a list price is not a bill. */
export function costExact(cost: CostTotals): string {
  if (cost.usd === undefined) {
    return "No turn reported a cost and no row could be priced at list prices";
  }
  return `${costTotalsTitle(cost)}\nEstimates use API list prices (${PRICE_DATE}), not subscription billing`;
}

/** The exact count of a token, for a cell's tooltip. */
export const exact = (number: number | undefined) =>
  number === undefined ? "None reported" : number.toLocaleString("en-US");
