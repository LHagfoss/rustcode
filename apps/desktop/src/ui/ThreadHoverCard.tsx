// What a thread row shows a moment after the pointer rests on it: the same thread
// with room to say more — its title, where it runs, the harness and model it runs
// on, what it is doing, when it last moved, the branch it works in and the last
// thing said in it (ui/Sidebar.tsx). A preview, not a control: it takes no
// pointer, holds no focus and closes on the pointer leaving, a scroll, a press,
// Escape or the moment its row is dragged (ui/sidebarDrag.tsx); the timing is the
// one every tooltip shares (lib/hover.ts).

import { Tooltip } from "radix-ui";
import { lazy, type ReactNode, Suspense, useEffect, useMemo } from "react";
import type { PullRequest } from "../acp/rustcode";
import type { SessionSummary } from "../acp/types";
import { useHoverTip } from "../lib/hover";
import { useApp } from "../state/store";
import { lastWords } from "../state/thread";
import { composeTipTrigger, cx, surfaceCollisionPadding, TipAnchor, tipSurface } from "./primitives";

const CardBody = lazy(() => import("./ThreadHoverBody"));

export function ThreadHoverCard({
  session,
  project,
  machine,
  hostState,
  harness,
  model,
  branch: rowBranch,
  status,
  statusTint,
  delegates,
  from,
  pull,
  unsynced,
  now,
  disabled,
  children,
}: {
  session: SessionSummary;
  /** Where the row runs, as the row names it. */
  project: string;
  /** The computer it runs on, when that is not this one (`state/threadKeys.ts`). */
  machine?: string;
  /** The paired machine's connection state, used to read the checkout branch while open. */
  hostState?: string;
  /** The harness's own name, when it is not RustCode's built-in one. */
  harness?: string;
  model?: string;
  /** The worktree branch, if known. */
  branch?: string;
  /** What the row's own chip says (`Working 1:57`, `Needs you`…), or that it is idle. */
  status: ReactNode;
  /** The tone of the row's chip. */
  statusTint?: string;
  /** The threads it started and still runs, in words. */
  delegates?: string;
  /** The thread it came from, when the row is not under it. */
  from?: string;
  pull?: PullRequest;
  /** A change made here that its machine has not heard yet. */
  unsynced?: boolean;
  /** The list's clock, so the card's age matches the rows'. */
  now: number;
  /** A row being dragged shows no card. */
  disabled?: boolean;
  children: ReactNode;
}) {
  const tip = useHoverTip("card");
  const open = tip.open && !disabled;
  // A row being dragged shows no card, and a fresh hover is what brings one back.
  const { dismiss } = tip;
  useEffect(() => {
    if (disabled) dismiss();
  }, [disabled, dismiss]);
  // The words are only worth reading out while the card is on screen.
  const items = useApp((s) => (open ? s.threads[session.id]?.items : undefined));
  const words = useMemo(() => (open ? lastWords(items) : undefined), [open, items]);
  const said = [harness, model].filter(Boolean).join(" · ");
  const anchor = open ? tip.triggerRef.current : null;
  return (
    <>
      {composeTipTrigger(children, tip.triggerProps)}
      {anchor?.isConnected && (
        <Suspense fallback={null}>
          <Tooltip.Root open disableHoverableContent>
            <Tooltip.Trigger asChild>
              <TipAnchor el={anchor} />
            </Tooltip.Trigger>
            <Tooltip.Portal>
              <Tooltip.Content
                side="right"
                align="start"
                sideOffset={6}
                collisionPadding={surfaceCollisionPadding}
                role="group"
                aria-label={`About ${session.title || "this thread"}`}
                className={cx(
                  tipSurface,
                  "pointer-events-none z-40 flex max-h-96 w-[292px] flex-col gap-2 overflow-hidden p-3",
                  tip.tookOver && "animate-none!",
                )}
              >
                <CardBody
                  session={session}
                  project={project}
                  machine={machine}
                  hostState={hostState}
                  said={said}
                  status={status}
                  statusTint={statusTint}
                  delegates={delegates}
                  from={from}
                  pull={pull}
                  unsynced={unsynced}
                  now={now}
                  rowBranch={rowBranch}
                  words={words}
                />
              </Tooltip.Content>
            </Tooltip.Portal>
          </Tooltip.Root>
        </Suspense>
      )}
    </>
  );
}
