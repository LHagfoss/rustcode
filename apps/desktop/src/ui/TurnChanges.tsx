// The "Changes" chip under a finished turn: what that turn changed, from its
// checkpoint (`_rustcode/checkpoints/diff`), and Rewind to before turn N, which
// goes back to just before that turn (files and conversation when the harness
// can rewind) and keeps the turns it leaves as an earlier attempt
// (state/attempts.ts). The label names the turn, because the rewind undoes that
// turn too: a chip that said "this turn" would read as keeping it. A turn the
// harness reported a completion for draws that card instead, so a turn never
// shows its changes twice (state/fold.ts `turnChangeLine`).

import { Popover } from "radix-ui";
import { useState } from "react";
import type { Checkpoint, PatchFile } from "../acp/v2";
import { parsePatch } from "../state/diff";
import { canRewind, rewindCheckpoint, setView, turnDiff, useApp } from "../state/store";
import { isRunning } from "../state/thread";
import { Patch } from "./DiffView";
import { FileDiff } from "./icons";
import { History } from "./iconsExtra";
import { Pill, Skeleton, Tooltip } from "./primitives";
import { DiffCount } from "./Rows";

export function TurnChanges({
  threadId,
  checkpoint,
  rewindable = true,
}: {
  threadId: string;
  checkpoint: Checkpoint;
  /** An earlier attempt's chip: its changes read, but a rewind starts from the live turn instead. */
  rewindable?: boolean;
}) {
  const [files, setFiles] = useState<PatchFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const thread = useApp((s) => s.threads[threadId]);
  const running = isRunning(thread);
  const rewind = thread ? canRewind(thread) : false;
  const keep = useApp((s) => !!s.agent?.checkpointAttempts);
  const load = () => {
    if (files) return;
    turnDiff(threadId, checkpoint.turn).then(setFiles, (e) =>
      setError(e instanceof Error ? e.message : String(e)),
    );
  };
  const rewindTo = () => void rewindCheckpoint(threadId, checkpoint);
  if (!checkpoint.filesChanged) return null;
  return (
    <Popover.Root onOpenChange={(open) => open && load()}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="flex h-[20px] items-center gap-1 rounded-full bg-fill-subtle px-2 font-medium text-caption text-fg-muted hover:bg-fill hover:text-fg data-[state=open]:bg-fill-strong"
        >
          <FileDiff size={12} />
          Changes
          <DiffCount added={checkpoint.insertions} removed={checkpoint.deletions} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={6}
          className="elevated z-40 flex max-h-[min(520px,70vh)] w-[min(640px,80vw)] flex-col gap-2 p-3"
        >
          <div className="flex items-center gap-2 px-1">
            <span className="font-semibold text-body">Turn {checkpoint.turn}</span>
            <span className="text-callout text-fg-muted">
              {checkpoint.filesChanged} file{checkpoint.filesChanged === 1 ? "" : "s"}
            </span>
            <span className="flex-1" />
            <Pill onClick={() => setView({ kind: "review", threadId })}>Review…</Pill>
            {rewindable &&
              (running ? (
                // A disabled button takes no pointer, so the tip hangs on a span that can.
                <Tooltip label="Stop the turn first">
                  <span className="inline-flex">
                    <Pill disabled>
                      <History size={12} /> Rewind to before turn {checkpoint.turn}
                    </Pill>
                  </span>
                </Tooltip>
              ) : (
                <Tooltip label={rewindNote(rewind, keep, checkpoint.turn)}>
                  <Pill onClick={rewindTo}>
                    <History size={12} /> Rewind to before turn {checkpoint.turn}
                  </Pill>
                </Tooltip>
              ))}
          </div>
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
            {error && <p className="px-1 text-callout text-fg-muted">{error}</p>}
            {!files && !error && <TurnFilesSkeleton />}
            {files?.map((f) => (
              <div key={f.path}>
                <div className="mb-1 flex items-center gap-1.5 text-caption">
                  <span className="font-bold font-mono text-[9px] text-fg-muted uppercase">
                    {f.status.slice(0, 1)}
                  </span>
                  <span className="truncate font-mono">{f.path}</span>
                  <DiffCount added={f.insertions} removed={f.deletions} />
                </div>
                <Patch lines={parsePatch(f.patch)} path={f.path} />
              </div>
            ))}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * What the rewind does, said above its button so the outcome is not a surprise: the conversation goes
 * too or it does not, and whether the state it abandons can be come back to. An engine that keeps
 * that state rewinds on one click; the other two put a confirm in front of it.
 */
export function rewindNote(rewind: boolean, keep: boolean, turn: number): string {
  if (!rewind)
    return `Put the files back to before turn ${turn}; this harness cannot rewind the conversation`;
  if (!keep)
    return `Put the files and the conversation back to before turn ${turn}; this server cannot keep the state it leaves, so there is no way back to it`;
  return `Put the files and the conversation back to before turn ${turn}; it and the turns after it stay below as an earlier attempt`;
}

/** The shape of two changed files: their header line, then the patch's lines. */
function TurnFilesSkeleton() {
  return (
    <div role="status" aria-label="Loading" className="flex flex-col gap-3">
      {[
        [72, 54, 88, 46, 62],
        [40, 66, 30],
      ].map((widths, file) => (
        <div key={file}>
          <div className="mb-1 flex items-center gap-1.5">
            <Skeleton className="h-2.5 w-2.5 rounded-xs" />
            <Skeleton className="h-2.5 w-40" />
            <Skeleton className="ml-auto h-2.5 w-16" />
          </div>
          <div className="flex flex-col gap-[3px] rounded-md bg-fill-subtle py-1">
            {widths.map((w, i) => (
              <div key={i} className="flex items-center gap-2 pr-3">
                <Skeleton className="h-[10px] w-[5ch] shrink-0 rounded-xs" />
                <Skeleton className="h-[10px]" style={{ width: `${w}%` }} />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
