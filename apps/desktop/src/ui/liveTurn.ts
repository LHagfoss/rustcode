import { isActivity, type LiveActivity } from "../state/fold";
import type { Row } from "./Transcript";

function isActiveTool(item: LiveActivity): boolean {
  return item.kind === "tool" && item.status !== "completed" && item.status !== "failed";
}

export function compactTurn(rows: Row[], start: number, expanded: boolean) {
  let latest = -1;
  let latestThought = -1;
  for (let i = rows.length - 1; i >= start; i--) {
    const row = rows[i]!;
    const item = row.item;
    if (row.approval || item?.kind === "user" || item?.kind === "question") break;
    if (item?.kind === "assistant") {
      latest = i;
      break;
    }
    if (latestThought < 0 && item?.kind === "thought" && item.text.trim()) {
      latestThought = i;
    }
  }

  let count = 0;
  let failed = 0;
  let write = start;
  let leading = 0;
  let anchored = false;
  const conversation: Row[] = [];
  const trailing: Row[] = [];
  let steps: LiveActivity[] | undefined;
  let activeSteps: LiveActivity[] | undefined;
  for (let i = start; i < rows.length; i++) {
    const row = rows[i]!;
    const item = row.item;
    if (row.approval || item?.kind === "user" || item?.kind === "question") {
      anchored = true;
      leading = 0;
      steps = undefined;
      activeSteps = undefined;
      for (const before of conversation) rows[write++] = before;
      conversation.length = 0;
      for (const after of trailing) rows[write++] = after;
      trailing.length = 0;
      rows[write++] = row;
    } else if (row.group || row.inFold) {
      if (!anchored) leading = conversation.length;
      if (row.group) {
        count += row.group.count;
        failed += row.group.failed;
      }
      steps = undefined;
      if (expanded) rows[write++] = row;
    } else if (i === latestThought && item?.kind === "thought") {
      if (!anchored) leading = conversation.length;
      steps = undefined;
      activeSteps = undefined;
      trailing.push({ ...row, liveThought: true });
    } else if (item && isActivity(item, i !== latest, false)) {
      if (!anchored) leading = conversation.length;
      count++;
      if (item.kind === "tool" && item.status === "failed") failed++;
      if (!expanded) {
        if (isActiveTool(item)) {
          if (!activeSteps) {
            activeSteps = [];
            trailing.push({ key: `live-active-${item.id}`, activity: activeSteps });
          }
          activeSteps.push(item);
        }
        continue;
      }
      if (latestThought >= 0 && i > latestThought) {
        if (!steps) {
          steps = [];
          trailing.push({ key: `live-steps-${item.id}`, activity: steps });
        }
        steps.push(item);
        continue;
      }
      if (!steps) {
        steps = [];
        const key = write === start ? "live-steps" : `live-steps-${item.id}`;
        rows[write++] = { key, activity: steps };
      }
      steps.push(item);
    } else {
      conversation.push(row);
    }
  }
  const header = start + leading;
  if (leading) {
    rows.copyWithin(header, start, write);
    write += leading;
    for (let i = 0; i < leading; i++) rows[start + i] = conversation[i]!;
  }
  for (let i = leading; i < conversation.length; i++) rows[write++] = conversation[i]!;
  for (const row of trailing) rows[write++] = row;
  rows.length = write;
  return { count, failed, header: anchored ? header : rows.length };
}
