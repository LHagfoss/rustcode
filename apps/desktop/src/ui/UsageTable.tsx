/**
 * Settings › Statistics's cost table: one row per harness, its costliest models under it, and one
 * line standing for the models it keeps behind that line. A model can be hidden from the table
 * (restored from the list underneath); hiding shortens the table and leaves every total alone.
 * The share bar above it orders the harnesses the same way, so a row and its slice line up.
 */

import { Fragment, useEffect, useMemo, useState } from "react";
import { modelTitle } from "../lib/modelNames";
import { count } from "../lib/plural";
import { type CostTotals, estimate } from "../state/pricing";
import { freshInput, type HarnessTotal, type ModelTotal } from "../state/statistics";
import { modelKey, withHidden } from "../state/usagePrefs";
import { costTotalsTitle, costValue, exact, tokensLabel } from "./costText";
import { HarnessIcon } from "./HarnessIcon";
import { ChevronRight, Eye, EyeOff } from "./icons";
import { cx, Tooltip } from "./primitives";
import { useGlide } from "./StatisticsCharts";
import { Action } from "./settingsKit";
import { behindLine, foldedLabel, foldModels, hasMore, sumModels } from "./usageRows";

/** The cost table's token columns that step out when its card is narrow. */
const NARROW_COLUMN = "@max-[36rem]/usage:hidden";

/** A model as the table names it: the id without a router's `provider/` prefix, titled. */
const modelName = (model: string): string => modelTitle(model.slice(model.lastIndexOf("/") + 1) || model);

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
  const folds = useMemo(
    () => new Map(groups.map((group) => [group.harness, foldModels(group.harness, group.models, hidden)])),
    [groups, hidden],
  );
  const foldsSomething = groups.some((group) => hasMore(folds.get(group.harness)!));
  const allOpen = !foldsSomething || groups.every((group) => open.has(group.harness));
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
    <div className="@container/usage overflow-x-auto">
      <table className="w-full border-collapse text-callout">
        <thead>
          <tr className="border-border border-b text-caption text-fg-muted">
            <th scope="col" className="px-4 py-2 text-left font-normal">
              Harness / model
            </th>
            <th scope="col" className="px-2 py-2 text-right font-normal">
              Cost
            </th>
            <th scope="col" className="px-2 py-2 text-right font-normal">
              Fresh input
            </th>
            <th scope="col" className="px-2 py-2 text-right font-normal">
              Output
            </th>
            <th scope="col" className={`px-2 py-2 text-right font-normal ${NARROW_COLUMN}`}>
              Cached
            </th>
            <th scope="col" className={`px-2 py-2 text-right font-normal ${NARROW_COLUMN}`}>
              Cache write
            </th>
            <th scope="col" className="px-4 py-2 text-right font-normal">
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
                  <NumberCell
                    count={freshInput(group.totals)}
                    missing={group.totals.turnsWithoutInputTokens}
                    label="fresh input"
                  />
                  <NumberCell
                    count={group.totals.output}
                    missing={group.totals.turnsWithoutOutputTokens}
                    label="output"
                  />
                  <NumberCell
                    narrow
                    count={group.totals.cached}
                    missing={group.totals.turnsWithoutCachedTokens}
                    label="cached"
                  />
                  <NumberCell
                    narrow
                    count={group.totals.cacheWrite}
                    missing={group.totals.turnsWithoutCacheWriteTokens}
                    label="cache write"
                  />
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
      {groups.length > 1 && foldsSomething && (
        <div className="flex justify-end px-4 pt-2">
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
        </div>
      )}
      {hiddenRows.length > 0 && (
        <div className="mt-3 border-border border-t px-4 pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption text-fg-muted">{count(hiddenRows.length, "hidden model")}</span>
            <Action quiet size="sm" onClick={() => onHidden(new Set())}>
              Restore all
            </Action>
          </div>
          <ul className="mt-1 flex flex-col">
            {hiddenRows.map(({ harness, model }) => (
              <li
                key={modelKey(harness, model.model)}
                className="flex min-w-0 items-center gap-2 py-1 text-caption text-fg-muted"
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
      <NumberCell
        count={freshInput(model.totals)}
        missing={model.totals.turnsWithoutInputTokens}
        label="fresh input"
      />
      <NumberCell
        count={model.totals.output}
        missing={model.totals.turnsWithoutOutputTokens}
        label="output"
      />
      <NumberCell
        narrow
        count={model.totals.cached}
        missing={model.totals.turnsWithoutCachedTokens}
        label="cached"
      />
      <NumberCell
        narrow
        count={model.totals.cacheWrite}
        missing={model.totals.turnsWithoutCacheWriteTokens}
        label="cache write"
      />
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
      <td className="px-2 py-1.5 text-right tabular">{tokensLabel(freshInput(totals))}</td>
      <td className="px-2 py-1.5 text-right tabular">{tokensLabel(totals.output)}</td>
      <td className={`px-2 py-1.5 text-right tabular ${NARROW_COLUMN}`}>{tokensLabel(totals.cached)}</td>
      <td className={`px-2 py-1.5 text-right tabular ${NARROW_COLUMN}`}>{tokensLabel(totals.cacheWrite)}</td>
      <td className="px-4 py-1.5 text-right tabular">{totals.turns}</td>
    </tr>
  );
}

/** The line that closes a harness's open models again. */
function MoreRow({ label, onToggle }: { label: string; onToggle: () => void }) {
  return (
    <tr className="border-border border-b last:border-b-0 text-caption text-fg-muted">
      <td colSpan={7} className="px-4 py-1.5 pl-9">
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

function NumberCell({
  count,
  missing,
  label,
  narrow,
}: {
  count: number | undefined;
  missing: number;
  label: string;
  /** Steps out when the table's card is narrow (cached and cache write). */
  narrow?: boolean;
}) {
  const partial = count !== undefined && missing > 0;
  return (
    <Tooltip label={countTitle(count, missing, label)}>
      <td
        className={narrow ? `px-2 py-2 text-right tabular ${NARROW_COLUMN}` : "px-2 py-2 text-right tabular"}
      >
        {tokensLabel(count)}
        {partial && <MissingMark label={`${missing} turns reported no ${label} tokens`} />}
      </td>
    </Tooltip>
  );
}

const countTitle = (count: number | undefined, missing: number, label: string) =>
  count === undefined
    ? `No turn in this row reported ${label} tokens`
    : `${exact(count)}${missing ? `; ${missing} turns reported no ${label} tokens` : ""}`;

/** A small mark after a number that covers only the turns that reported it; its cell's tip says why. */
function MissingMark({ label }: { label: string }) {
  return (
    <span role="img" aria-label={label} className="shrink-0 text-fg-faint">
      *
    </span>
  );
}
