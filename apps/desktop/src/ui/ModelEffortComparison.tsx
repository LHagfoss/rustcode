import type { UsageReport, UsageRow } from "../acp/rustcode";
import { saveText } from "../lib/native";
import { formatCost } from "../state/pricing";
import { type ComparisonExportContext, comparisonCsv, comparisonExport } from "../state/statisticsExport";
import { formatDuration } from "../state/threadFormat";
import { toast } from "../state/toastActions";
import { tokensLabel } from "./costText";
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

export function ModelEffortComparison({
  report,
  names,
  machineNames,
  exportContext,
}: {
  report: UsageReport;
  names: Map<string, string>;
  machineNames: Record<string, string>;
  exportContext: Omit<ComparisonExportContext, "exportedAt">;
}) {
  const columns = [
    "Input",
    "Output",
    "Cached input",
    "Harness cost",
    "Estimated API value",
    "Turn time",
    "Turns",
  ];
  const save = async (format: "csv" | "json") => {
    const data = comparisonExport(report, { ...exportContext, exportedAt: new Date().toISOString() });
    const text = format === "csv" ? comparisonCsv(data) : JSON.stringify(data, null, 2);
    try {
      const saved = await saveText(`rustcode-model-comparison.${format}`, text);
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
      title="Model and effort"
      action={
        <div className="flex gap-2">
          <Action
            aria-label="Export comparison as CSV"
            size="sm"
            disabled={!report.rows.length}
            onClick={() => void save("csv")}
          >
            Export CSV
          </Action>
          <Action
            aria-label="Export comparison as JSON"
            size="sm"
            disabled={!report.rows.length}
            onClick={() => void save("json")}
          >
            Export JSON
          </Action>
        </div>
      }
      footer={
        <>
          <p>
            Input and cached input follow each harness's reporting and may overlap. Harness cost is reported,
            not necessarily billed. API equivalent applies catalog rates to normalized reported tokens; it is
            an estimate, not a charge. Partial estimates omit unreported counters or unpriced turns. Turn time
            is summed wall time and can overlap. Quota utilization and completed tasks are not attributed to
            these rows.
          </p>
          {report.priceCatalogs?.map((catalog) => (
            <p key={JSON.stringify([catalog.host, catalog.source, catalog.asOf])}>
              {catalog.host ? (machineNames[catalog.host] ?? catalog.host) : "This computer"}:{" "}
              {catalog.source} · rates read {catalog.asOf}
            </p>
          ))}
        </>
      }
    >
      {report.rows.length ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[700px] text-left text-body">
            <thead className="text-caption text-fg-muted">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium">
                  Model · effort
                </th>
                {columns.map((column) => (
                  <th scope="col" className="px-3 py-3 font-medium" key={column}>
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.rows.map((row) => (
                <tr
                  key={JSON.stringify([row.harness, row.model, row.effort])}
                  className="border-border border-t"
                >
                  <th scope="row" className="px-4 py-3 font-medium">
                    <div>
                      {row.model ? modelName(row.model) : "Unknown model"} · {row.effort ?? "Unknown effort"}
                    </div>
                    <div className="text-caption text-fg-muted">{names.get(row.harness) ?? row.harness}</div>
                  </th>
                  {comparisonValues(row).map((value, index) => (
                    <td className="px-3 py-3 tabular-nums" key={columns[index]}>
                      {value}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Row title="No usage recorded in this period" />
      )}
      {report.truncated && (
        <p className="px-4 py-2 text-caption text-warning">Only the first 1,000 groups are included.</p>
      )}
    </Group>
  );
}
