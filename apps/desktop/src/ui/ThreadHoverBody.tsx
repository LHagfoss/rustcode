import type { ReactNode } from "react";
import type { PullRequest } from "../acp/rustcode";
import { displayPath, type SessionSummary } from "../acp/types";
import { useCheckoutBranch } from "../state/checkoutBranch";
import { useApp, worktreeOf } from "../state/store";
import { messageTime } from "../state/thread";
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
import { cx } from "./primitives";

/** One line of the card: a mark, then what it says. */
function Line({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cx("flex min-w-0 items-center gap-1.5 text-sub text-fg-muted", className)}>
      {children}
    </span>
  );
}

/** What the card says, drawn only while the card is open. */
export default function CardBody({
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
