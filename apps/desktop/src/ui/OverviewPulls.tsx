import type { PullRequest } from "../acp/rustcode";
import { pullState } from "../state/pulls";
import { relativeAge } from "../state/thread";
import { GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from "./icons";
import { type PullPill, pullPill } from "./overview";
import { cx } from "./primitives";
import { DiffCount } from "./Rows";

/** How many pulls the section shows before it asks: the rest are behind one press. */
export const PULL_ROWS = 3;

const STATE_MARK = {
  open: GitPullRequest,
  draft: GitPullRequestDraft,
  merged: GitMerge,
  closed: GitPullRequestClosed,
} as const;

const STATE_ICON_TONE = {
  open: "text-success",
  draft: "text-fg-muted",
  merged: "text-accent",
  closed: "text-danger",
} as const;

/** A pull's tallies in the app's tone: open is success, a draft is quiet, the rest speak for themselves. */
const PILL_TONE: Record<PullPill["tone"], string> = {
  accent: "bg-accent/16 text-accent",
  success: "bg-success/12 text-success",
  warning: "bg-warning/14 text-warning",
  muted: "bg-fill text-fg-muted",
  danger: "bg-danger/12 text-danger",
};

function StateMark({ pull }: { pull: PullRequest }) {
  const state = pullState(pull);
  const Mark = STATE_MARK[state];
  return <Mark size={14} strokeWidth={2} className={cx("mt-0.5 shrink-0", STATE_ICON_TONE[state])} />;
}

/** A pull's own line: its title, then what it is by number, size or age, and its state on the right. */
export function PullRow({ pull, onOpen }: { pull: PullRequest; onOpen: () => void }) {
  const pill = pullPill(pull);
  const sized = pull.additions + pull.deletions > 0;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-fill-subtle"
    >
      <StateMark pull={pull} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate font-medium text-body">{pull.title}</span>
        <span className="flex items-center gap-1.5 text-caption text-fg-muted">
          <span className="shrink-0 tabular">#{pull.number}</span>
          <span className="shrink-0 text-fg-faint">·</span>
          {sized ? (
            <DiffCount added={pull.additions} removed={pull.deletions} />
          ) : (
            <span className="truncate">{relativeAge(pull.updatedAt)}</span>
          )}
        </span>
      </span>
      <span
        className={cx(
          "mt-0.5 flex h-[18px] shrink-0 items-center rounded-full px-1.5 font-medium text-caption",
          PILL_TONE[pill.tone],
        )}
      >
        {pill.label}
      </span>
    </button>
  );
}
