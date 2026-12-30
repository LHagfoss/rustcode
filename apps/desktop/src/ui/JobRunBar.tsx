// Above the field of a thread a scheduled job's run started: which job it was, and the way back to
// it. A quiet run settles itself, so a generic "Settled" bar there read as if the user had settled
// an ordinary thread; this one says what the thread is instead.

import { isJobRunThread, useLoopThreads } from "../state/loops";
import { useApp } from "../state/store";
import { setView } from "../state/viewActions";
import { Repeat } from "./icons";
import { TranscriptPair } from "./TranscriptParts";

/** Open the Jobs view on one job, expanded: the way back from one of its runs. */
export function showJob(id: string): void {
  useLoopThreads.setState({ reveal: id });
  setView({ kind: "loops" });
}

/** The job a thread is a run of, by id and name, or null for any other thread. */
export function useJobRun(threadId: string): { id?: string; name?: string } | null {
  const session = useApp((s) => s.sessions.find((item) => item.id === threadId));
  const runs = useLoopThreads((s) => s.runs);
  const id = useLoopThreads((s) => s.loopOf[threadId]) ?? session?.scheduledJob;
  const name = useLoopThreads((s) => s.byThread[threadId]);
  if (!isJobRunThread({ id: threadId, scheduledJob: session?.scheduledJob }, runs)) return null;
  return { id, name };
}

export function JobRunBar({ threadId }: { threadId: string }) {
  const run = useJobRun(threadId);
  if (!run) return null;
  return (
    <div role="status" className="flex max-w-xl items-start gap-2 py-1 rc-in">
      <TranscriptPair icon={<Repeat size={16} />} title={run.name || "Autopilot"}>
        {run.id ? (
          <button
            type="button"
            className="hover:text-fg hover:underline"
            onClick={() => run.id && showJob(run.id)}
          >
            View autopilot
          </button>
        ) : (
          "Scheduled run"
        )}
      </TranscriptPair>
    </div>
  );
}
