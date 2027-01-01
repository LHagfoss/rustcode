import { useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import type { PlanEntry } from "../../acp/types";
import { modelName, projectName } from "../../acp/types";
import { STATUS_LABEL } from "../../acp/v2";
import { appPlatform } from "../../lib/platform";
import { useNow } from "../../lib/useNow";
import { currentChoice } from "../../state/harness";
import { engineBusy } from "../../state/runState";
import { useApp, worktreeOf } from "../../state/store";
import { isLoading, isRunning } from "../../state/thread";
import { splitThreadKey } from "../../state/threadKeys";
import { sessionById, statusOf } from "../../state/threadStatus";
import { verification } from "../../state/verification";
import { delegateBranchCount } from "../DelegateTree";
import { useStoredTurns, withStoredTurns } from "../storedTurns";
import { itemFacts, useChanges } from "../ThreadDetails";
import { automaticWaitMs, threadBilling, threadTotals } from "../threadTotals";

type Facts = Parameters<typeof itemFacts>[0];
const NO_PLAN: PlanEntry[] = [];
const EMPTY: Facts = { running: false, counts: { messages: 0, tools: 0, startedAt: undefined }, entries: [] };

/** Everything the Thread info layouts draw for the selected thread, read the way ThreadDetails reads it. */
export function useThreadInfo() {
  const id = useApp((s) => s.selectedId);
  const thread = useApp(
    useShallow((s) => {
      const t = s.selectedId ? s.threads[s.selectedId] : undefined;
      return t
        ? {
            harness: t.harness,
            cwd: t.cwd,
            usage: t.usage,
            enginePhase: t.enginePhase,
            turnStartedAt: t.turn?.startedAt,
            running: isRunning(t),
            loading: isLoading(t),
            title: t.title,
            plan: t.plan ?? NO_PLAN,
            planClocks: t.planClocks,
            configOptions: t.configOptions,
          }
        : undefined;
    }),
  );
  const worktree = useApp((s) => (s.selectedId ? worktreeOf(s, s.selectedId) : undefined));
  const links = useApp((s) => s.links.links);
  const host = id ? splitThreadKey(id).host : "";
  const machine = useApp((s) => s.machineNames[host]);
  const summary = useApp((s) => (s.selectedId ? sessionById(s, s.selectedId) : undefined));
  const choice = currentChoice(thread, summary);
  const pullsOn = useApp((s) => !!s.agent?.pullRequests);
  const harnessId = choice.harness;
  const harnessEntry = useApp((s) =>
    harnessId ? s.harnesses?.harnesses.find((h) => h.id === harnessId) : undefined,
  );
  const status = useApp((s) => (s.selectedId ? statusOf(s, s.selectedId) : "idle"));
  const running =
    !!thread && (thread.running || thread.loading || !!thread.enginePhase || engineBusy(status));
  const changes = useChanges(host, thread?.cwd, !!thread?.running);
  const derived = useRef<Facts>(EMPTY);
  const evidence = useRef(verification());
  const { counts, entries, label, warning, tip } = useApp(
    useShallow((s) => {
      const items = s.selectedId ? s.threads[s.selectedId]?.items : undefined;
      if (items !== derived.current.items) evidence.current = verification(items);
      derived.current = itemFacts(derived.current, items, running);
      return { counts: derived.current.counts, entries: derived.current.entries, ...evidence.current };
    }),
  );
  const stored = useStoredTurns(id ?? undefined, entries.length);
  const turns = useMemo(() => withStoredTurns(entries, stored), [entries, stored]);
  const liveStart = thread?.turnStartedAt ?? thread?.enginePhase?.startedAt;
  const items = derived.current.items;
  const waits = useMemo(() => automaticWaitMs(items ?? [], liveStart), [items, liveStart]);
  const now = useNow(liveStart !== undefined);
  const totals = useMemo(
    () =>
      threadTotals(
        turns,
        thread?.usage,
        harnessId,
        summary?.model,
        waits + (liveStart === undefined ? 0 : Math.max(0, now - liveStart)),
      ),
    [turns, thread?.usage, harnessId, summary?.model, liveStart, now, waits],
  );
  const delegates = useMemo(() => (id ? delegateBranchCount(id, links) : 0), [id, links]);

  if (!id || !thread) return undefined;
  const files = changes?.files ?? [];
  const account = thread.harness?.account ?? summary?.account;
  return {
    id,
    host,
    cwd: thread.cwd,
    repo: worktree?.repo || thread.cwd,
    title: summary?.title ?? thread.title ?? "Untitled thread",
    status,
    verification: { label, warning, tip },
    statusLabel: STATUS_LABEL[status],
    running,
    harnessId,
    harnessName: harnessId ? (harnessEntry?.name ?? harnessId) : undefined,
    model: modelName(choice.model),
    rawModel: choice.model,
    account,
    billing: threadBilling(harnessEntry, account),
    machineLabel:
      machine ?? (host ? "Paired computer" : appPlatform() === "mac" ? "This Mac" : "This computer"),
    project: projectName(worktree?.repo || thread.cwd),
    isWorktree: !!worktree,
    worktreePath: worktree?.path,
    workflow: worktree?.workflow,
    branch: worktree?.branch ?? changes?.branch,
    changes,
    files,
    added: files.reduce((sum, f) => sum + f.added, 0),
    removed: files.reduce((sum, f) => sum + f.removed, 0),
    counts,
    updatedAt: summary?.updatedAt,
    turns,
    totals,
    usage: thread.usage,
    plan: thread.plan,
    planClocks: thread.planClocks,
    pullsOn,
    delegates,
  };
}

export type ThreadInfo = NonNullable<ReturnType<typeof useThreadInfo>>;
