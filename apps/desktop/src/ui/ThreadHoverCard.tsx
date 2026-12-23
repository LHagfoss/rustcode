// What a thread row shows a moment after the pointer rests on it: the same thread
// with room to say more — its title, where it runs, the harness and model it runs
// on, what it is doing, when it last moved, the branch it works in and the last
// thing said in it (ui/Sidebar.tsx). A preview, not a control: it takes no
// pointer, holds no focus and closes on the pointer leaving, a scroll, a press,
// Escape or the moment its row is dragged (ui/sidebarDrag.tsx); the timing is the
// one every tooltip shares (lib/hover.ts).

import { Tooltip } from "radix-ui";
import { type ReactNode, useEffect, useMemo } from "react";
import type { PullRequest } from "../acp/rustcode";
import { displayPath, type SessionSummary } from "../acp/types";
import { useHoverTip } from "../lib/hover";
import { useCheckoutBranch } from "../state/checkoutBranch";
import { useApp, worktreeOf } from "../state/store";
import { lastWords, messageTime } from "../state/thread";
import {
  Bot,
  CloudUpload,
  CornerUpLeft,
  Folder,
  GitBranch,
  GitPullRequestArrow,
  Laptop,
  MessageSquare,
} from "./icons";
import { ProjectMark } from "./ProjectMark";
import { composeTipTrigger, cx, surfaceCollisionPadding, TipAnchor, tipSurface } from "./primitives";

/** One line of the card: a mark, then what it says. */
function Line({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cx("flex min-w-0 items-center gap-1.5 text-sub text-fg-muted", className)}>
      {children}
    </span>
  );
}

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
      )}
    </>
  );
}

/** What the card says, drawn only while the card is open. */
function CardBody({
  session,
  project,
  machine,
  hostState,
  said,
  status,
  statusTint,
  delegates,
  from,
  pull,
  unsynced,
  now,
  rowBranch,
  words,
}: {
  session: SessionSummary;
  project: string;
  machine?: string;
  hostState?: string;
  said: string;
  status: ReactNode;
  statusTint?: string;
  delegates?: string;
  from?: string;
  pull?: PullRequest;
  unsynced?: boolean;
  now: number;
  rowBranch?: string;
  words?: string;
}) {
  const repo = useApp((s) => worktreeOf(s, session.id)?.repo);
  const worktreeBranch = rowBranch || session.worktree?.branch;
  const checkout = useCheckoutBranch(session, hostState, !worktreeBranch);
  const branch = worktreeBranch || checkout?.branch;
  return (
    <>
      <span className="min-w-0 truncate font-medium text-body text-fg">{session.title || "New thread"}</span>
      <span className="flex min-w-0 flex-col gap-1">
        <Line>
          <ProjectMark
            name={project}
            project={session.workspaceUnknown ? undefined : { path: repo || session.cwd, host: session.host }}
          />
          <span className="min-w-0 truncate">{project}</span>
        </Line>
        {machine && (
          <Line>
            <Laptop size={12} className="shrink-0" />
            <span className="min-w-0 truncate">Runs on {machine}</span>
          </Line>
        )}
        {said && <Line>{said}</Line>}
        <Line>
          <span className={cx("size-1.5 shrink-0 rounded-full bg-current", statusTint)} aria-hidden />
          <span className={cx("min-w-0 truncate", statusTint)}>{status}</span>
          <span className="text-fg-faint">·</span>
          <span className="shrink-0">{messageTime(session.updatedAt, now)}</span>
        </Line>
        {delegates && (
          <Line>
            <Bot size={12} className="mt-[3px] shrink-0 self-start" />
            <span className="line-clamp-2 min-w-0">{delegates}</span>
          </Line>
        )}
        {from && (
          <Line>
            <CornerUpLeft size={12} className="shrink-0" />
            <span className="min-w-0 truncate">Started {from}</span>
          </Line>
        )}
        {unsynced && (
          <Line>
            <CloudUpload size={12} className="shrink-0" />
            <span className="min-w-0 truncate">Your change syncs when {machine ?? "it"} is back</span>
          </Line>
        )}
        {pull && (
          <Line>
            <GitPullRequestArrow size={12} className="shrink-0" />
            <span className="min-w-0 truncate">
              #{pull.number} {pull.title}
            </span>
          </Line>
        )}
        {branch && (
          <Line>
            <GitBranch size={12} className="shrink-0" />
            <span className="min-w-0 truncate font-mono text-[10px]">{branch}</span>
          </Line>
        )}
        <Line>
          <Folder size={12} className="shrink-0" />
          <span className="min-w-0 truncate font-mono text-[10px]">{displayPath(session.cwd)}</span>
        </Line>
      </span>
      {words && (
        <span className="flex min-w-0 items-start gap-1.5 border-border border-t pt-2 text-fg-muted text-sub">
          <MessageSquare size={12} className="mt-[3px] shrink-0" />
          <span className="line-clamp-3 min-w-0">{words}</span>
        </span>
      )}
    </>
  );
}
