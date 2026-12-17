import type { UsageReport, UsageRow } from "../acp/rustcode";
import { formatCost } from "../state/pricing";
import { formatDuration } from "../state/threadFormat";
import { tokensLabel } from "./costText";
import { Group, Row } from "./settingsKit";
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
    duration,
    row.turns.toLocaleString(),
  ];
}

export function ModelEffortComparison({
  report,
  names,
}: {
  report: UsageReport;
  names: Map<string, string>;
}) {
  const columns = ["Input", "Output", "Cached input", "Harness cost", "Turn time", "Turns"];
  return (
    <Group
      title="Model and effort"
      footer="Input and cached input follow each harness's reporting and may overlap. Costs are reported by harnesses, not necessarily bills. Missing values are not zero; partial values omit turns without a report. Turn time is summed wall time and can overlap across threads. Quota utilization and completed tasks are not attributed to these rows."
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
