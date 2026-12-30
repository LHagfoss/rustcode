import { isActivity, type LiveActivity } from "../state/fold";
import type { TranscriptItem } from "../state/thread";
import type { Row } from "./Transcript";

export function listActivityRuns(rows: Row[], detail: "compact" | "detailed") {
  let write = 0;
  let steps: LiveActivity[] | undefined;
  let fold: string | undefined;
  for (const row of rows) {
    const item = row.item;
    const eligible = detail === "compact" ? row.inFold?.startsWith("fold-") : item?.kind === "tool";
    if (eligible && item && isActivity(item, true, !!row.approval)) {
      if (!steps || fold !== row.inFold) {
        fold = row.inFold;
        steps = [];
        rows[write++] = { key: `calls-${row.key}`, activity: steps, inFold: row.inFold };
      }
      steps.push(item);
    } else {
      steps = undefined;
      rows[write++] = row;
    }
  }
  rows.length = write;
}

export function compactTurn(
  rows: Row[],
  start: number,
  expanded: boolean,
  completed: readonly string[] = [],
) {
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
  const delegates: Row[] = [];
  const trailing: Row[] = [];
  let steps: LiveActivity[] | undefined;
  for (let i = start; i < rows.length; i++) {
    const row = rows[i]!;
    const item = row.item;
    if (row.approval || item?.kind === "user" || item?.kind === "question") {
      anchored = true;
      leading = 0;
      steps = undefined;
      for (const before of conversation) rows[write++] = before;
      conversation.length = 0;
      for (const delegate of delegates) rows[write++] = delegate;
      delegates.length = 0;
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
    } else if (row.threads) {
      steps = undefined;
      if (row.threads.every((action) => completed.includes(action.id))) {
        count += row.threads.length;
        if (expanded) rows[write++] = row;
      } else {
        delegates.push(row);
      }
    } else if (i === latestThought && item?.kind === "thought") {
      if (!anchored) leading = conversation.length;
      steps = undefined;
      trailing.push({ ...row, liveThought: true });
    } else if (item && isActivity(item, i !== latest, false)) {
      if (!anchored) leading = conversation.length;
      count++;
      if (item.kind === "tool" && item.status === "failed") failed++;
      if (!expanded) continue;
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
  for (const delegate of delegates) rows[write++] = delegate;
  for (const row of trailing) rows[write++] = row;
  rows.length = write;
  return { count, failed, header: rows.length };
}

export function startsTurn(item: TranscriptItem | undefined) {
  return (
    (item?.kind === "user" && !item.steered) ||
    item?.kind === "turnEnd" ||
    (item?.kind === "notice" && item.turnStart === "woken")
  );
}

export function liveToolCount(items: readonly TranscriptItem[]) {
  let calls = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (startsTurn(item)) break;
    if (item.kind === "tool") calls++;
  }
  return calls;
}
