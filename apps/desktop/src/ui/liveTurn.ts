import { compactLiveSteps, isActivity, liveActivityStart } from "../state/fold";
import type { Row } from "./Transcript";

export function compactTurn(rows: Row[], start: number, expanded: boolean) {
  let tail = liveActivityStart(rows, start);
  let latest = -1;
  for (let i = rows.length - 1; i >= start; i--) {
    const item = rows[i]!.item;
    if (item?.kind === "user" || item?.kind === "question") break;
    if (item?.kind === "assistant") {
      latest = i;
      if (i < rows.length - 1) tail = Math.max(tail, i + 1);
      break;
    }
  }
  for (let i = rows.length - 1; i >= tail; i--) {
    if (rows[i]!.approval) {
      tail = i + 1;
      break;
    }
  }
  const steps = compactLiveSteps(rows, tail);
  let count = steps.length;
  let failed = steps.filter((step) => step.kind === "tool" && step.status === "failed").length;
  let listAt = start;
  let write = start;
  for (let i = start; i < tail; i++) {
    const row = rows[i]!;
    if (row.approval) listAt = i + 1;
    const item = row.item;
    const activity = item && isActivity(item, i !== latest, !!row.approval);
    if (activity || row.group) {
      if (!row.inFold) {
        count += row.group?.count ?? 1;
        failed += row.group?.failed ?? Number(item?.kind === "tool" && item.status === "failed");
      }
      if (!expanded) continue;
    }
    rows[write++] = row;
  }
  if (expanded && steps.length) rows.splice(listAt, 0, { key: "live-steps", activity: steps });
  if (write < tail) rows.splice(write, tail - write);
  return { count, failed };
}
