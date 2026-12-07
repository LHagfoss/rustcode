import { reloadThread } from "./lostTurns";
import { settleStop, stopPending } from "./stopTrace";
import { updateThread, useApp } from "./store";
import { finishTurn } from "./thread";
import { announceFinished, finishToast } from "./threadNotices";
import { isRejoined } from "./turn";

/**
 * The engine says no turn runs on the thread any more. A rejoined one (`thread.ts` `rejoinTurn`)
 * has no prompt response to end it, so it ends here: as stopped when the
 * user pressed Stop, which holds the queue, and otherwise by reading the thread again, whose replay
 * says how the turn ended and whose load starts what the queue kept.
 */
export function turnPhaseEnded(id: string): void {
  const rejoined = isRejoined(useApp.getState().threads[id]);
  const stopped = rejoined && stopPending(id);
  if (stopped) settleStop(id, "ended", "cancelled");
  updateThread(id, (t) => ({
    ...(rejoined ? finishTurn(t, stopped ? "cancelled" : "completed", Date.now()) : t),
    enginePhase: undefined,
  }));
  if (!rejoined || stopped) return;
  void reloadThread(id).then(() => {
    const last = useApp.getState().threads[id]?.items.findLast((item) => item.kind !== "turnEnd");
    if (last?.kind === "notice" && last.tone === "error") finishToast(id, "failed");
    else announceFinished(id);
  });
}
