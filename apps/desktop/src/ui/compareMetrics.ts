import type { SessionUsage } from "../acp/types";
import { rowTokens } from "../lib/trace";
import { type Link, workedTime } from "../state/orchestration";
import type { TurnEntry } from "./overview";
import { type StoredTurn, withStoredTurns } from "./storedTurns";
import { threadTotals } from "./threadTotals";

export function compareMetrics(
  link: Link,
  entries: TurnEntry[],
  stored: readonly StoredTurn[],
  usage?: SessionUsage,
) {
  const turns = entries.length
    ? withStoredTurns(entries, stored)
    : stored.map(
        (row): TurnEntry => ({
          id: String(row.startedAt),
          prompt: "",
          outcome: "completed",
          elapsedMs: row.durationMs,
          cost: row.cost,
          tokens: rowTokens(row),
          counts: {
            inputTokens: row.inputTokens,
            outputTokens: row.outputTokens,
            cachedTokens: row.cachedTokens,
          },
        }),
      );
  const totals = threadTotals(turns, usage, link.harness, link.model);
  return {
    ...totals,
    duration: workedTime(link, link.settledAt ?? Date.now()) ?? (totals.workedMs || undefined),
  };
}

export function testPath(path: string) {
  return /(?:^|\/)(?:__tests__|tests?|specs?|e2e)\/|(?:^|\/)test_[^/]+\.py$|[._](?:test|spec)\.[^/]+$/i.test(
    path,
  );
}
