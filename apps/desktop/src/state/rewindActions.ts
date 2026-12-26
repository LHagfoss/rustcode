import { obj, str } from "../acp/jsonrpc";
import {
  type Checkpoint,
  checkpointsByTurn,
  parseRestoreAnswer,
  parseTurnDiff,
  type RestoreAnswer,
  V2Method,
} from "../acp/v2";
import { rewindPreview } from "../ui/RewindPreview";
import { type Attempt, splitAtTurn, transcriptTurns } from "./attempts";
import { refreshCheckpoints } from "./checkpointActions";
import {
  type AppState,
  askConfirm,
  canRewind,
  engine,
  errorText,
  openThread,
  toast,
  updateThread,
  useApp,
} from "./store";
import { isRunning, localId, type ThreadState, type TranscriptItem } from "./thread";

const get = () => useApp.getState();
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);

/**
 * Rewind to before turn N: put the files back to that turn's checkpoint, and the conversation with them
 * when the harness can rewind. With `keep`, the state it abandons is kept as a checkpoint first,
 * so the attempt it leaves can be returned to. The restored files and the reloaded conversation
 * are the feedback; the caller says what happened to the transcript.
 */
export async function restoreCheckpoint(
  id: string,
  turn: number,
  { rewind, keep, expectedTree }: { rewind: boolean; keep: boolean; expectedTree?: string },
): Promise<RestoreAnswer | undefined> {
  try {
    const result = await engine().request(
      V2Method.checkpointRestore,
      { session_id: id, turn, rewind, keep, expected_tree: expectedTree ?? null },
      60_000,
    );
    const answer = parseRestoreAnswer(result);
    if (answer.conversation === "rewound") {
      updateThread(id, (t) => ({ ...t, load: { phase: "idle" as const } }));
      set((s) => {
        const { [id]: _gone, ...threads } = s.threads;
        return { threads };
      });
      await openThread(id);
    }
    void refreshCheckpoints(id);
    return answer;
  } catch (error) {
    toast(`Could not rewind: ${errorText(error)}`, "error");
    return undefined;
  }
}

/** Whether this engine keeps the state a rewind abandons, so there is a way back to it. */
function keepsAbandonedState(): boolean {
  return !!get().agent?.checkpointAttempts;
}

/**
 * Rewind to a turn's checkpoint. The turns it leaves stay in the app as an earlier attempt, faded
 * under a divider below the transcript (`state/attempts.ts`), and the state they ended in is kept,
 * so "go back to this attempt" can put the files there again. A harness that cannot rewind its
 * conversation gets the files only, and says so: the thread stays as it is.
 */
export async function rewindCheckpoint(id: string, checkpoint: Checkpoint): Promise<void> {
  const thread = get().threads[id];
  if (!thread || isRunning(thread)) return;
  const rewind = canRewind(thread);
  const keep = rewind && keepsAbandonedState();
  try {
    const { turn } = checkpoint;
    const answer = await engine().request(
      V2Method.checkpointDiff,
      { session_id: id, turn, preview: true },
      30000,
    );
    const expectedTree = str(obj(answer)?.preview_tree);
    const files = parseTurnDiff(answer);
    if (get().selectedId !== id || get().confirm) return;
    askConfirm({
      title: rewind ? `Rewind to before turn ${turn}?` : `Put the files back to before turn ${turn}?`,
      message: !rewind
        ? "Only files go back. This harness keeps the conversation."
        : keep
          ? "Files and conversation go back. Later turns stay available as an earlier attempt."
          : "Files and conversation go back. This server cannot keep the current state.",
      preview: expectedTree ? rewindPreview(files) : "This server cannot preview file changes.",
      action: rewind ? "Rewind" : "Files Only",
      destructive: true,
      run: () => void runRewind(id, turn, { rewind, keep, expectedTree }),
    });
  } catch (error) {
    toast(`Could not preview rewind: ${errorText(error)}`, "error");
  }
}

/** The rewind itself: what it abandons becomes an attempt, then the thread reads from the cut. */
async function runRewind(
  id: string,
  turn: number,
  { rewind, keep, expectedTree }: { rewind: boolean; keep: boolean; expectedTree?: string },
): Promise<void> {
  const thread = get().threads[id];
  if (!thread) return;
  const tail = abandonsAt(thread, turn);
  const answer = await restoreCheckpoint(id, turn, { rewind, keep, expectedTree });
  if (!answer) return;
  if (answer.conversation !== "rewound") {
    toast(
      answer.rewindError
        ? `The files went back to before turn ${turn}. The conversation stayed: ${answer.rewindError}`
        : `The files went back to before turn ${turn}. The conversation stayed.`,
      answer.rewindError ? "error" : "success",
    );
    return;
  }
  if (!tail) {
    toast(`The files went back to before turn ${turn}.`, "success");
    return;
  }
  const attempt: Attempt = {
    id: localId("attempt"),
    at: Date.now(),
    turn,
    head: answer.kept,
    items: tail,
  };
  set((s) => ({ attempts: { ...s.attempts, [id]: [attempt, ...(s.attempts[id] ?? [])] } }));
}

/** The turns a rewind to `turn` abandons: from the message that started it to the transcript's end. */
function abandonsAt(thread: ThreadState, turn: number): TranscriptItem[] | undefined {
  const byEnd = checkpointsByTurn(transcriptTurns(thread.items), get().checkpoints[thread.id] ?? []);
  const end = Object.entries(byEnd).find(([, checkpoint]) => checkpoint.turn === turn)?.[0];
  if (!end) return undefined;
  return splitAtTurn(thread.items, end)?.tail;
}
