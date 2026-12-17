/**
 * Settings › Statistics's cost table: one row per harness, its costliest models under it, and one
 * line standing for the models it keeps behind that line. A model can be hidden from the table
 * (restored from the list underneath); hiding shortens the table and leaves every total alone.
 * The share bar above it orders the harnesses the same way, so a row and its slice line up.
 */

import { Fragment, useEffect, useMemo, useState } from "react";
import type { UsageTotals } from "../acp/rustcode";
import { modelTitle } from "../lib/modelNames";
import { count } from "../lib/plural";
import { type CostTotals, estimate } from "../state/pricing";
import { freshInput, type HarnessTotal, type ModelTotal, usedTokens } from "../state/statistics";
import { modelKey, withHidden } from "../state/usagePrefs";
import { costTotalsTitle, costValue, exact, tokensLabel } from "./costText";
import { HarnessIcon } from "./HarnessIcon";
import { ChevronRight, Eye, EyeOff } from "./icons";
import { cx, Tooltip } from "./primitives";
import { useGlide } from "./StatisticsCharts";
import { Action } from "./settingsKit";
import { behindLine, foldedLabel, foldModels, hasMore, sumModels } from "./usageRows";

/** A model as the table names it: the id without a router's `provider/` prefix, titled. */
export const modelName = (model: string): string =>
  modelTitle(model.slice(model.lastIndexOf("/") + 1) || model);

function usedOf(totals: UsageTotals): number | undefined {
  return totals.input === undefined && totals.output === undefined ? undefined : usedTokens(totals);
}

function tokenBreakdownTip(totals: UsageTotals): string {
  const total = usedOf(totals);
  if (total === undefined) return "No turn in this row reported token counts";
  const parts = [
    exact(total) ?? "Unknown",
    `${tokensLabel(freshInput(totals))} fresh`,
    `${tokensLabel(totals.output)} out`,
  ];
  if (totals.cached !== undefined) parts.push(`${tokensLabel(totals.cached)} cached`);
  if (totals.cacheWrite !== undefined) parts.push(`${tokensLabel(totals.cacheWrite)} cache write`);
  if (totals.turnsWithoutTokens > 0) {
    parts.push(`${count(totals.turnsWithoutTokens, "turn")} missing token counts`);
  }
  return parts.join(" · ");
}

export interface UsageTableProps {
  groups: HarnessTotal[];
  names: Map<string, string>;
  costs: Map<string, CostTotals>;
  hovered: string | null;
  onHover: (harness: string | null) => void;
  hidden: ReadonlySet<string>;
  /** A model row's hide or restore, by its `harness/model` key. */
  onHidden: (next: ReadonlySet<string>) => void;
}

export function UsageTable({ groups, names, costs, hovered, onHover, hidden, onHidden }: UsageTableProps) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [showHidden, setShowHidden] = useState(false);
  const folds = useMemo(
    () => new Map(groups.map((group) => [group.harness, foldModels(group.harness, group.models, hidden)])),
    [groups, hidden],
  );
  const foldsSomething = groups.some((group) => hasMore(folds.get(group.harness)!));
  const allOpen =
    !foldsSomething ||
    groups.filter((g) => hasMore(folds.get(g.harness)!)).every((group) => open.has(group.harness));
  const hiddenRows = groups.flatMap((group) =>
    folds.get(group.harness)!.hidden.map((model) => ({ harness: group.harness, model })),
  );
  const order = groups
    .map((group) => `${group.harness}(${group.models.map((model) => model.model).join(",")})`)
    .join("|");
  const body = useGlide<HTMLTableSectionElement>(`${order}|${[...hidden].join(",")}|${[...open].join(",")}`);
  const [touch, setTouch] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(pointer: coarse)");
    setTouch(media.matches);
    const listen = () => setTouch(media.matches);
    media.addEventListener("change", listen);
    return () => media.removeEventListener("change", listen);
  }, []);
  const lit = (harness: string) => !touch && hovered === harness;
  const name = (harness: string) => names.get(harness) ?? harness;
  const hide = (harness: string, model: string, next: boolean) =>
    onHidden(withHidden(hidden, modelKey(harness, model), next));

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-callout">
        <thead>
          <tr className="border-border border-b text-caption text-fg-muted">
            <th scope="col" className="px-4 py-2 text-left font-normal">
              Harness / model
            </th>
            <th scope="col" className="w-24 px-2 py-2 text-right font-normal">
              Cost
            </th>
            <th scope="col" className="w-24 px-2 py-2 text-right font-normal">
              Tokens
            </th>
            <th scope="col" className="w-20 px-4 py-2 text-right font-normal">
              Turns
            </th>
          </tr>
        </thead>
        <tbody ref={body}>
          {groups.map((group) => {
            const groupCost = costs.get(group.harness) ?? { unknownTurns: 0 };
            const fold = folds.get(group.harness)!;
            const raised = open.has(group.harness);
            const rest = behindLine(fold);
            return (
              <Fragment key={group.harness}>
                <tr
                  data-glide={`h:${group.harness}`}
                  onPointerEnter={() => onHover(group.harness)}
                  onPointerLeave={() => onHover(null)}
                  className={cx("border-border border-b bg-surface-2/50", lit(group.harness) && "bg-fill")}
                >
                  <th scope="row" className="min-w-0 px-4 py-2 text-left font-medium">
                    <span className="flex min-w-0 items-center gap-2">
                      <HarnessIcon id={group.harness} name={name(group.harness)} size={13} />
                      <Tooltip
                        label={`${count(group.models.length, "model")} · ${count(group.totals.turns, "turn")}`}
                      >
                        <span className="truncate">{name(group.harness)}</span>
                      </Tooltip>
                      {fold.hidden.length > 0 && (
                        <Tooltip
                          label={`${count(fold.hidden.length, "model")} hidden from this table; they still count here and in the totals`}
                        >
                          <span className="shrink-0 text-caption text-fg-faint">
                            {fold.hidden.length} hidden
                          </span>
                        </Tooltip>
                      )}
                    </span>
                  </th>
                  <Tooltip label={costTotalsTitle(groupCost)}>
                    <td className="px-2 py-2 text-right tabular">{costValue(groupCost)}</td>
                  </Tooltip>
                  <TokensCell totals={group.totals} />
                  <td className="px-4 py-2 text-right text-fg-muted tabular">{group.totals.turns}</td>
                </tr>
                {fold.shown.map((model) => (
                  <ModelRow
                    key={model.model || "unknown"}
                    harness={group.harness}
                    model={model}
                    lit={lit(group.harness)}
                    onHide={() => hide(group.harness, model.model, true)}
                  />
                ))}
                {raised &&
                  rest.map((model) => (
                    <ModelRow
                      key={model.model || "unknown"}
                      harness={group.harness}
                      model={model}
                      lit={lit(group.harness)}
                      onHide={() => hide(group.harness, model.model, true)}
                    />
                  ))}
                {!raised && rest.length > 0 && (
                  <FoldedRow
                    key={`more:${group.harness}`}
                    label={foldedLabel(rest)}
                    models={rest}
                    onOpen={() => setOpen((was) => new Set(was).add(group.harness))}
                  />
                )}
                {raised && rest.length > 0 && (
                  <MoreRow
                    label={`Show fewer ${name(group.harness)} models`}
                    onToggle={() =>
                      setOpen((was) => {
                        const next = new Set(was);
                        next.delete(group.harness);
                        return next;
                      })
                    }
                  />
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {(hiddenRows.length > 0 || foldsSomething) && (
        <div className="flex items-center justify-between gap-2 px-4 py-2">
          {hiddenRows.length > 0 ? (
            <button
              type="button"
              aria-expanded={showHidden}
              onClick={() => setShowHidden(!showHidden)}
              className="flex items-center gap-1 text-callout text-fg-muted hover:text-fg"
            >
              <ChevronRight size={14} className={showHidden ? "rotate-90" : ""} />
              {count(hiddenRows.length, "hidden model")}
            </button>
          ) : (
            <span />
          )}
          {showHidden && hiddenRows.length > 0 ? (
            <Action quiet size="sm" onClick={() => onHidden(new Set())}>
              Restore all
            </Action>
          ) : (
            foldsSomething && (
              <Action
                quiet
                size="sm"
                onClick={() =>
                  setOpen(
                    allOpen
                      ? new Set()
                      : new Set(groups.filter((g) => hasMore(folds.get(g.harness)!)).map((g) => g.harness)),
                  )
                }
              >
                {allOpen ? "Show fewer models" : "Show all models"}
              </Action>
            )
          )}
        </div>
      )}
      {showHidden && hiddenRows.length > 0 && (
        <div className="border-border border-t px-4 pb-3">
          <ul className="mt-1 flex flex-col">
            {hiddenRows.map(({ harness, model }) => (
              <li
                key={modelKey(harness, model.model)}
                className="flex min-w-0 items-center gap-2 py-2 text-callout text-fg-muted"
              >
                <HarnessIcon id={harness} name={name(harness)} size={12} />
                <span className="truncate">{model.model ? modelName(model.model) : "Unknown model"}</span>
                <span className="shrink-0 text-fg-muted">{name(harness)}</span>
                <span className="ml-auto shrink-0 tabular">{costValue(model.cost)}</span>
                <Tooltip label={`Show this model in the table again`}>
                  <button
                    type="button"
                    aria-label={`Show ${model.model || "this model"} again`}
                    onClick={() => hide(harness, model.model, false)}
                    className="flex shrink-0 items-center gap-1 rounded-full px-2 text-fg-faint hover:bg-fill hover:text-fg"
                  >
                    <Eye size={12} />
                  </button>
                </Tooltip>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ModelRow({
  harness,
  model,
  lit,
  onHide,
}: {
  harness: string;
  model: ModelTotal;
  lit: boolean;
  onHide: () => void;
}) {
  const title = model.model || "The harness did not record a model";
  const as = estimate(harness, model.model, model.totals);
  const note =
    model.cost.estimatedUsd !== undefined && as && as.pricedAs !== model.model
      ? ` (at ${modelName(as.pricedAs)}'s list price)`
      : "";
  return (
    <tr
      data-glide={`m:${harness}/${model.model}`}
      className={cx("group/row border-border border-b last:border-b-0", lit && "bg-fill-subtle")}
    >
      <td className="min-w-0 px-4 py-2 pl-9 text-fg-muted">
        <span className="flex min-w-0 items-center gap-2">
          <Tooltip label={title}>
            <span className="truncate">{model.model ? modelName(model.model) : "Unknown model"}</span>
          </Tooltip>
          <Tooltip label={`Hide this model from the table; its cost still counts in the totals`}>
            <button
              type="button"
              aria-label={`Hide ${model.model || "this model"}`}
              onClick={onHide}
              className="pointer-coarse:opacity-100 ml-1 flex size-5 shrink-0 items-center justify-center rounded-full text-fg-faint opacity-0 hover:bg-fill hover:text-fg focus-visible:opacity-100 group-hover/row:opacity-100"
            >
              <EyeOff size={12} />
            </button>
          </Tooltip>
        </span>
      </td>
      <Tooltip label={`${costTotalsTitle(model.cost)}${note}`}>
        <td className="px-2 py-2 text-right tabular">
          {costValue(model.cost)}
          {model.cost.usd !== undefined && model.cost.unknownTurns > 0 && (
            <span className="text-fg-faint">†</span>
          )}
        </td>
      </Tooltip>
      <TokensCell totals={model.totals} />
      <td className="px-4 py-2 text-right text-fg-muted tabular">{model.totals.turns}</td>
    </tr>
  );
}

/** One line in place of the models a harness keeps back, with their totals, that opens them. */
function FoldedRow({
  label,
  models,
  onOpen,
}: {
  label: string;
  models: readonly ModelTotal[];
  onOpen: () => void;
}) {
  const { totals, cost } = sumModels(models);
  return (
    <tr
      data-glide={`folded:${label}`}
      className="border-border border-b last:border-b-0 text-caption text-fg-muted hover:bg-fill-subtle"
    >
      <td colSpan={2} className="min-w-0 px-4 py-1.5 pl-9">
        <button
          type="button"
          onClick={onOpen}
          className="flex min-w-0 items-center gap-1 rounded-sm text-left hover:text-fg-muted"
        >
          <ChevronRight size={12} className="shrink-0" aria-hidden />
          <span className="truncate">{label}</span>
          <Tooltip label={costTotalsTitle(cost)}>
            <span className="shrink-0 tabular">{costValue(cost)}</span>
          </Tooltip>
        </button>
      </td>
      <td className="px-2 py-1.5 text-right tabular">{tokensLabel(usedOf(totals))}</td>
      <td className="px-4 py-1.5 text-right tabular">{totals.turns}</td>
    </tr>
  );
}

/** The line that closes a harness's open models again. */
function MoreRow({ label, onToggle }: { label: string; onToggle: () => void }) {
  return (
    <tr className="border-border border-b last:border-b-0 text-caption text-fg-muted">
      <td colSpan={4} className="px-4 py-1.5 pl-9">
        <button
          type="button"
          onClick={onToggle}
          className="flex min-w-0 items-center gap-1 rounded-sm hover:text-fg-muted"
        >
          <ChevronRight size={12} className="shrink-0 rotate-90" aria-hidden />
          <span className="truncate">{label}</span>
        </button>
      </td>
    </tr>
  );
}

function TokensCell({ totals }: { totals: UsageTotals }) {
  const total = usedOf(totals);
  const partial = total !== undefined && totals.turnsWithoutTokens > 0;
  return (
    <Tooltip label={tokenBreakdownTip(totals)}>
      <td className="px-2 py-2 text-right tabular">
        {tokensLabel(total)}
        {partial && (
          <MissingMark label={`${count(totals.turnsWithoutTokens, "turn")} reported no token counts`} />
        )}
      </td>
    </Tooltip>
  );
}

/** A small mark after a number that covers only the turns that reported it; its cell's tip says why. */
function MissingMark({ label }: { label: string }) {
  return (
    <span role="img" aria-label={label} className="shrink-0 text-fg-faint">
      *
    </span>
  );
}
