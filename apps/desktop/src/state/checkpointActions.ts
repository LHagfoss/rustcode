// Checkpoints: listing a thread's checkpoints and turn diffs, rewinding to one, and returning
// to an earlier attempt. Split out of state/store.ts; the state it writes still lives in the app store.

import { type Checkpoint, type PatchFile, parseCheckpoints, parseTurnDiff, V2Method } from "../acp/v2";
import { type AppState, askConfirm, connectionFor, engine, threadIsRemote, toast, useApp } from "./store";
import { isRunning } from "./thread";

// Read through `useApp` at call time: store.ts imports this module, so `useApp` is not defined yet
// while this one loads.
const get = () => useApp.getState();
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);

export async function refreshCheckpoints(id: string): Promise<void> {
  // Checkpoints are files on the machine that ran the turn: this computer cannot read another's.
  const connection = connectionFor("");
  if (threadIsRemote(id) || !connection || !get().features.checkpoints) return;
  try {
    const list = parseCheckpoints(
      await connection.request(V2Method.checkpointList, { session_id: id }, 15_000),
    );
    set((s) => ({ checkpoints: { ...s.checkpoints, [id]: list } }));
  } catch {
    // A thread outside a git repository has none.
  }
}

/** What one turn changed: its checkpoint against the next (or the working tree). */
export async function turnDiff(id: string, turn: number): Promise<PatchFile[]> {
  return parseTurnDiff(await engine().request(V2Method.checkpointDiff, { session_id: id, turn }, 30_000));
}

export async function rewindCheckpoint(id: string, checkpoint: Checkpoint): Promise<void> {
  const actions = await import("./rewindActions");
  return actions.rewindCheckpoint(id, checkpoint);
}

/**
 * Go back to an earlier attempt: the files return to where it ended. The conversation cannot
 * follow (its messages are out of the thread's context for good), so the transcript stays as it
 * reads, and the confirm says so rather than pretending the two go together.
 */
export function returnToAttempt(threadId: string, attemptId: string): void {
  const attempt = get().attempts[threadId]?.find((a) => a.id === attemptId);
  const thread = get().threads[threadId];
  if (!attempt || attempt.head === undefined || !thread || isRunning(thread)) return;
  const head = attempt.head;
  askConfirm({
    title: "Go back to this attempt?",
    message:
      "The files go back to where this attempt ended. Its messages cannot: they are no longer in the thread's context, so the thread keeps reading as it does now.",
    action: "Restore the Files",
    run: async () => {
      const { restoreCheckpoint } = await import("./rewindActions");
      void restoreCheckpoint(threadId, head, { rewind: false, keep: false }).then((answer) => {
        if (answer) toast("Files restored to the earlier attempt", "success");
      });
    },
  });
}
