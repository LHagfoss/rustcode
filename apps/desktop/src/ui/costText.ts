/**
 * How a cost reads on Settings › Statistics: the headline value, the line under it, the exact
 * breakdown on hover, and the token totals beside it. One place, so the tiles, the cost table and
 * the thread rows cannot word the same number two ways.
 */

import { count } from "../lib/plural";
import { type CostTotals, formatCost, PRICE_DATE } from "../state/pricing";
import { formatTokens as compactTokens } from "../state/thread";

/** A headcount as the page writes it, or an em dash when the harness reported none. */
export function tokensLabel(number: number | undefined): string {
  return number === undefined ? "—" : compactTokens(number);
}

/** A USD amount to four places, for a tooltip that should not round. */
export const exactUsd = (usd: number): string => `$${usd.toFixed(4)}`;

/** A total's headline: ≈ when any part is estimated, `unknown` when nothing is. */
export function costValue(cost: CostTotals): string {
  if (cost.usd === undefined) return "unknown";
  return `${cost.estimatedUsd !== undefined ? "≈" : ""}${formatCost(cost.usd)}`;
}

/** The reported and estimated parts, and what the total leaves out. */
export function costNote(cost: CostTotals): string {
  const parts: string[] = [];
  if (cost.reportedUsd !== undefined) parts.push(`${formatCost(cost.reportedUsd)} reported`);
  if (cost.estimatedUsd !== undefined) parts.push(`${formatCost(cost.estimatedUsd)} est.`);
  if (cost.unknownTurns > 0) parts.push(`${count(cost.unknownTurns, "turn")} unknown`);
  return parts.length ? parts.join(" · ") : "nothing reported or priced";
}

/** The exact breakdown, and the caveat that a list price is not a bill. */
export function costExact(cost: CostTotals): string {
  if (cost.usd === undefined) {
    return "No turn reported a cost and no row could be priced at list prices";
  }
  const parts = [
    cost.reportedUsd !== undefined ? `${exactUsd(cost.reportedUsd)} reported` : "",
    cost.estimatedUsd !== undefined ? `${exactUsd(cost.estimatedUsd)} estimated` : "",
  ].filter(Boolean);
  const left = cost.unknownTurns > 0 ? `; ${cost.unknownTurns} turns reported no cost of their own` : "";
  return `${exactUsd(cost.usd)} USD: ${parts.join(" + ")}${left}. Estimates use API list prices on ${PRICE_DATE}, which is not necessarily what a subscription bills`;
}

/** A harness or model row's cost: the sum of its rows, ≈ when any part is estimated. */
export function costTotalsTitle(cost: CostTotals): string {
  if (cost.usd === undefined) return "No reported cost or applicable list price";
  const parts = [
    cost.reportedUsd !== undefined ? `${exactUsd(cost.reportedUsd)} reported` : "",
    cost.estimatedUsd !== undefined ? `${exactUsd(cost.estimatedUsd)} estimated` : "",
  ].filter(Boolean);
  const left = cost.unknownTurns > 0 ? `; ${cost.unknownTurns} turns reported no cost` : "";
  return `${exactUsd(cost.usd)} USD: ${parts.join(" + ")}${left}`;
}

/** The exact count of a token, for a cell's tooltip. */
export const exact = (number: number | undefined) =>
  number === undefined ? "None reported" : number.toLocaleString("en-US");
