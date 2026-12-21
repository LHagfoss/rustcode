import { DropdownMenu } from "radix-ui";

import type { UsageReport, UsageRow } from "../acp/rustcode";
import { saveText } from "../lib/native";
import { useNow } from "../lib/useNow";
import { formatCost } from "../state/pricing";
import {
  type ComparisonExportContext,
  comparisonCsv,
  comparisonExport,
  responseTimes,
} from "../state/statisticsExport";
import { formatDuration } from "../state/threadFormat";
import { toast } from "../state/toastActions";
import { tokensLabel } from "./costText";
import { type Delivery, DeliveryComparison, deliveryText } from "./DeliveryComparison";
import { HarnessIcon } from "./HarnessIcon";
import { ChevronDown } from "./icons";
import { MenuContent, menuItem, menuLabel, Segments } from "./primitives";
import { Action, Group, Row } from "./settingsKit";
import { modelName } from "./UsageTable";

function amount(value: number | undefined, missing: number): string {
  if (value === undefined) return "Not reported";
  return `${tokensLabel(value)}${missing ? " · partial" : ""}`;
}

export function comparisonValues(row: UsageRow): string[] {
  const cost =
    row.cost === undefined
      ? "Not reported"
      : `${formatCost(row.cost)}${row.turnsWithoutCost ? " · partial" : ""}`;
  const duration =
    row.totalTurnMs === undefined
      ? "Not reported"
      : `${formatDuration(row.totalTurnMs)}${row.timedTurns === undefined || row.timedTurns < row.turns ? " · partial" : ""}`;
  return [
    amount(row.input, row.turnsWithoutInputTokens),
    amount(row.output, row.turnsWithoutOutputTokens),
    amount(row.cached, row.turnsWithoutCachedTokens),
    cost,
    row.apiEquivalent === undefined
      ? "Not available"
      : `${formatCost(row.apiEquivalent)}${row.apiPricedTurns !== row.turns || row.apiCounterGaps === undefined || row.apiCounterGaps > 0 ? " · partial" : ""}`,
    duration,
    row.turns.toLocaleString(),
  ];
}

export function ResponseTimes({
  received,
  names,
}: {
  received: UsageReport["received"];
  names: Record<string, string>;
}) {
  const now = useNow(Boolean(received?.length));
  if (!received?.length) return null;
  return (
    <div className="px-4 py-3 text-caption text-fg-muted">
      {responseTimes(received, now).map(({ machine, received_at, stale }, i) => (
        <p key={received[i]?.host} className={stale ? "text-warning" : undefined}>
          {names[received[i]?.host ?? ""] ?? machine} ·{" "}
          {received_at ? `Received ${new Date(received_at).toLocaleString()}` : "Receipt time unknown"}
          {stale && " · Over 30 seconds old. Refresh for current results."}
        </p>
      ))}
    </div>
  );
}

export function ModelEffortComparison({
  report,
  delivery,
  view,
  setView,
  names,
  machineNames,
  exportContext,
}: {
  report: UsageReport;
  delivery: Delivery;
  view: "Summary" | "Tokens" | "Delivery";
  setView: (value: "Summary" | "Tokens" | "Delivery") => void;
  names: Map<string, string>;
  machineNames: Record<string, string>;
  exportContext: Omit<ComparisonExportContext, "exportedAt">;
}) {
  const breakdown = ["account", "project", "machine"].includes(report.groupBy);
  const heading =
    report.groupBy === "account" ? "Account" : report.groupBy === "project" ? "Project" : "Recorded machine";
  const isDelivery = view === "Delivery";
  const columns =
    view === "Summary" ? ["Activity", "Harness cost", "Est. API value"] : ["Input", "Output", "Cached input"];
  const save = async (format: "csv" | "json") => {
    const context = { ...exportContext, exportedAt: new Date().toISOString() };
    const serialize = () => {
      if (isDelivery)
        return delivery.data ? deliveryText(delivery.data, context, format, delivery.tag) : null;
      const data = comparisonExport(report, context);
      return format === "csv" ? comparisonCsv(data) : JSON.stringify(data, null, 2);
    };
    try {
      const text = serialize();
      if (text === null) return;
      const saved = await saveText(
        `rustcode-${isDelivery ? "delivery" : breakdown ? report.groupBy : "model"}-comparison.${format}`,
        text,
      );
      if (saved) toast("Comparison exported", "success");
    } catch (error) {
      toast(
        `Could not export comparison: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
  };
  return (
    <Group
      title={breakdown ? heading : "Model and effort"}
      action={
        <div className="flex items-center gap-2">
          <Segments
            label="Comparison metrics"
            size="sm"
            options={[
              { value: "Summary", label: "Summary" },
              { value: "Tokens", label: "Tokens" },
              ...(breakdown ? [] : [{ value: "Delivery" as const, label: "Delivery" }]),
            ]}
            value={view}
            onChange={setView}
          />

          <DropdownMenu.Root modal={false}>
            <DropdownMenu.Trigger asChild>
              <Action
                size="sm"
                quiet
                disabled={isDelivery ? !delivery.data?.rows.length : !report.rows.length}
              >
                Export <ChevronDown size={12} />
              </Action>
            </DropdownMenu.Trigger>
            <MenuContent align="end">
              <DropdownMenu.Label className={menuLabel}>
                {isDelivery ? "Export delivery" : "Export summary and tokens"}
              </DropdownMenu.Label>
              <DropdownMenu.Item className={menuItem} onSelect={() => void save("csv")}>
                CSV
              </DropdownMenu.Item>
              <DropdownMenu.Item className={menuItem} onSelect={() => void save("json")}>
                JSON
              </DropdownMenu.Item>
            </MenuContent>
          </DropdownMenu.Root>
        </div>
      }
      footer={
        isDelivery ? (
          "Includes threads started in this period with one merged or closed PR, one linked thread per PR and a consistent harness, model and effort. Totals include closed attempts. A dash means some turns lack that reading. Turn time adds durations even when work overlaps. Harness cost may differ from billed spend. Rate limits count recorded errors. Machines are shown separately."
        ) : (
          <>
            {breakdown && (
              <p>
                Rows are separate per source computer. A label can cover multiple harnesses. Delivery is
                available under Model and effort.
              </p>
            )}
            <p>
              Input and cached input follow each harness's reporting and may overlap. Harness cost is
              reported, not necessarily billed. API equivalent applies catalog rates to normalized reported
              tokens; it is an estimate, not a charge. Partial estimates omit unreported counters or unpriced
              turns. Turn time is summed wall time and can overlap. Quota utilization and completed tasks are
              not attributed to these rows.
            </p>
            {report.priceCatalogs?.map((catalog) => (
              <p key={JSON.stringify([catalog.host, catalog.source, catalog.asOf])}>
                {catalog.host ? (machineNames[catalog.host] ?? catalog.host) : "This computer"}:{" "}
                {catalog.source} · rates read {catalog.asOf}
              </p>
            ))}
          </>
        )
      }
    >
      <ResponseTimes received={isDelivery ? delivery.data?.received : report.received} names={machineNames} />
      {isDelivery ? (
        <DeliveryComparison delivery={delivery} names={machineNames} />
      ) : report.rows.length ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] table-fixed text-left text-body">
            <thead className="text-caption text-fg-muted">
              <tr>
                <th scope="col" className="w-[36%] px-4 py-3 font-medium">
                  {breakdown ? heading : "Model"}
                </th>
                {columns.map((column) => (
                  <th scope="col" className="px-4 py-3 text-right font-medium" key={column}>
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.rows.map((row) => {
                const name = names.get(row.harness) ?? row.harness;
                const [input, output, cached, cost, estimate, duration, turns] = comparisonValues(row);
                const metrics =
                  view === "Summary"
                    ? [
                        <>
                          {turns} {row.turns === 1 ? "turn" : "turns"}
                          <div className="mt-1 text-caption text-fg-muted">{duration}</div>
                        </>,
                        cost,
                        estimate,
                      ]
                    : [input, output, cached];
                return (
                  <tr
                    key={JSON.stringify([row.sourceHost, row.groupLabel, row.harness, row.model, row.effort])}
                    className="border-border border-t hover:bg-fill"
                  >
                    <th scope="row" className="px-4 py-3 font-medium">
                      {breakdown ? (
                        <div className="min-w-0 [overflow-wrap:anywhere]">
                          {row.groupLabel || "Not recorded"}
                          <div className="mt-1 text-caption text-fg-muted">
                            {row.sourceHost
                              ? (machineNames[row.sourceHost] ?? row.sourceHost)
                              : "This computer"}
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center gap-3">
                          <HarnessIcon id={row.harness} name={name} size={16} />
                          <div className="min-w-0 [overflow-wrap:anywhere]">
                            {row.model ? modelName(row.model) : "Unknown model"}
                            <div className="mt-1 flex flex-wrap items-center gap-1 text-caption text-fg-muted font-normal">
                              {name}
                              <span aria-hidden="true">·</span>
                              <span>{row.effort ?? "Unknown effort"}</span>
                            </div>
                          </div>
                        </div>
                      )}
                    </th>
                    {metrics.map((metric, index) => (
                      <td
                        key={columns[index]}
                        className="px-4 py-3 text-right tabular-nums [overflow-wrap:anywhere]"
                      >
                        {typeof metric === "string" && metric.startsWith("Not ") ? (
                          <span className="text-caption text-fg-muted">{metric}</span>
                        ) : (
                          metric
                        )}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <Row title="No usage recorded in this period" />
      )}
      {!isDelivery && report.truncated && (
        <p className="px-4 py-2 text-caption text-warning">Only the first 1,000 groups are included.</p>
      )}
    </Group>
  );
}
