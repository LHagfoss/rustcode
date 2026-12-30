// Fan-out compare: one prompt run on several harnesses, each in its own
// worktree thread, side by side: harness, status, files changed and the
// diff stat of its branch, its answer, and Open / Review. "Keep this" puts
// the chosen thread up for review and marks the others done.

import { useEffect, useState } from "react";
import { gitChangeSummary } from "../lib/native";
import { reviewRequest } from "../state/decisionNavigation";
import { keepFanOut, stateOf } from "../state/host";
import { accountLabelOf } from "../state/logins";
import { canKeepCandidate, LINK_LABEL, type Link } from "../state/orchestration";
import { formatCost } from "../state/pricing";
import { selectThread, setView, statusOf, useApp, worktreeOf } from "../state/store";
import { formatDuration, formatTokens } from "../state/thread";
import { verification } from "../state/verification";
import { compareMetrics, testPath } from "./compareMetrics";
import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleX,
  ExternalLink,
  FileDiff,
  GitBranch,
  ListChecks,
} from "./icons";
import { ViewHeader } from "./MainHeader";
import { Markdown } from "./Markdown";
import { turnEntries } from "./overview";
import { Pill, Spinner, Tooltip } from "./primitives";
import { DiffCount } from "./Rows";
import { StatusChip } from "./Status";
import { useStoredTurns } from "./storedTurns";
import { costTotal, threadBilling } from "./threadTotals";

function useBranchStat(threadId: string, running: boolean) {
  const wt = useApp((s) => worktreeOf(s, threadId));
  const cwd = useApp((s) => s.threads[threadId]?.cwd);
  const [stat, setStat] = useState<{ tests: number; files: number; added: number; removed: number } | null>(
    null,
  );
  useEffect(() => {
    if (running) return;
    const folder = wt?.path ?? cwd;
    if (!folder) return;
    let live = true;
    void gitChangeSummary(folder, wt?.base)
      .then((c) => {
        if (!live || !c) return;
        setStat({
          files: c.files.length,
          tests: c.files.filter((f) => testPath(f.path)).length,
          added: c.files.reduce((n, f) => n + f.added, 0),
          removed: c.files.reduce((n, f) => n + f.removed, 0),
        });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [wt?.path, wt?.base, cwd, running]);
  return running ? null : stat;
}

function Evidence({ link, running }: { link: Link; running: boolean }) {
  const thread = useApp((s) => s.threads[link.target]);
  const harness = useApp((s) => s.harnesses?.harnesses.find((h) => h.id === link.harness));
  const stored = useStoredTurns(link.target, running ? 0 : 1);
  const result = verification(thread?.items);
  const failed = result.label === "Test command failed";
  const Icon = failed
    ? CircleX
    : result.warning
      ? CircleAlert
      : result.label === "Test command passed"
        ? CircleCheck
        : ListChecks;
  const metrics = compareMetrics(link, turnEntries(thread?.items ?? [], running), stored, thread?.usage);
  const cost = costTotal(metrics, threadBilling(harness, link.account), formatCost);
  return (
    <>
      <dl className="grid grid-cols-3 gap-2 rounded-lg bg-fill-subtle px-3 py-2 text-caption text-fg-muted">
        <div className="flex flex-col-reverse">
          <dt>Work time</dt>
          <dd className="font-medium tabular text-fg">
            {metrics.duration === undefined ? "–" : formatDuration(metrics.duration)}
          </dd>
        </div>
        <Tooltip label={cost.tip}>
          <div
            className="flex flex-col-reverse"
            aria-description={cost.tip}
            tabIndex={cost.tip ? 0 : undefined}
          >
            <dt>{cost.label}</dt>
            <dd className="font-medium tabular text-fg">{cost.value}</dd>
          </div>
        </Tooltip>
        <div className="flex flex-col-reverse">
          <dt>Tokens</dt>
          <dd className="font-medium tabular text-fg">
            {metrics.tokens === undefined ? "–" : formatTokens(metrics.tokens)}
          </dd>
        </div>
      </dl>
      <Tooltip label={result.tip}>
        <span
          tabIndex={result.tip ? 0 : undefined}
          aria-description={result.tip}
          className={`flex items-center gap-1.5 self-start text-callout ${failed ? "text-danger" : result.warning ? "text-warning" : "text-fg-muted"}`}
        >
          <Icon size={14} aria-hidden="true" />
          {thread?.items.length ? result.label : "Test history unavailable"}
        </span>
      </Tooltip>
    </>
  );
}

function CompareCard({ link, fanOut, kept }: { link: Link; fanOut: string; kept?: string }) {
  const state = useApp((s) => stateOf(s, link));
  const status = useApp((s) => statusOf(s, link.target));
  const harness = useApp(
    (s) => s.harnesses?.harnesses.find((h) => h.id === link.harness)?.name ?? link.harness ?? "RustCode",
  );
  // Two logins of one harness read apart here too, not only on the approval card.
  const account = useApp((s) =>
    accountLabelOf(
      s.harnesses?.harnesses.find((h) => h.id === link.harness),
      link.account,
    ),
  );
  const wt = useApp((s) => worktreeOf(s, link.target));
  const running = state === "working" || state === "queued";
  const stat = useBranchStat(link.target, running);
  const isKept = kept === link.target;
  const blocked = state === "needs_user";
  return (
    <article
      className={`flex min-w-[260px] flex-1 flex-col self-start gap-2 rounded-xl bg-surface p-4 transition-[box-shadow] duration-150 rc-in ${
        isKept ? "ring-1 ring-accent" : ""
      }`}
    >
      <header className="flex items-center gap-2">
        <span className="font-semibold text-body">{harness}</span>
        {account && <span className="truncate text-caption text-fg-muted">{account}</span>}
        <StatusChip status={status} />
        <span className="flex-1" />
        <span className="flex items-center gap-1 text-caption text-fg-muted">
          {running && <Spinner size={10} />}
          {LINK_LABEL[state]}
        </span>
      </header>
      {link.model && <span className="-mt-1 truncate text-caption text-fg-muted">{link.model}</span>}
      <Evidence link={link} running={running} />
      {wt && (
        <span className="flex items-center gap-1 truncate font-mono text-caption text-fg-muted">
          <GitBranch size={12} className="shrink-0" />
          {wt.branch}
        </span>
      )}
      <div className="flex flex-wrap items-center gap-2 text-callout">
        <FileDiff size={13} className="text-fg-muted" />
        {stat ? (
          <>
            <span>
              {stat.files} file{stat.files === 1 ? "" : "s"} changed
            </span>
            <DiffCount added={stat.added} removed={stat.removed} />
            <span className="text-caption text-fg-muted">
              · {stat.tests} test {stat.tests === 1 ? "file" : "files"}
            </span>
          </>
        ) : link.filesChanged !== undefined ? (
          <span>
            {link.filesChanged} file{link.filesChanged === 1 ? "" : "s"} changed
          </span>
        ) : (
          <span className="text-fg-faint">{running ? "Working…" : "No changes read yet"}</span>
        )}
      </div>
      <div className="max-h-[320px] min-h-[80px] flex-1 overflow-y-auto rounded-lg bg-fill-subtle px-3 py-2">
        {link.answer ? (
          <Markdown text={link.answer} className="text-callout" />
        ) : (
          <span className="text-callout text-fg-faint">
            {running ? "The answer shows when the turn ends." : "No answer."}
          </span>
        )}
      </div>
      <footer className="flex flex-wrap gap-1.5">
        <Pill
          prominent={blocked}
          onClick={() => (blocked ? reviewRequest(link.target) : selectThread(link.target))}
        >
          <ExternalLink size={12} /> {blocked ? "Review request" : "Open"}
        </Pill>
        <Pill onClick={() => setView({ kind: "review", threadId: link.target })}>
          <FileDiff size={12} /> Review
        </Pill>
        <span className="flex-1" />
        <Pill
          prominent={!isKept}
          disabled={isKept || !canKeepCandidate(link, state)}
          onClick={() => void keepFanOut(fanOut, link.target)}
        >
          <Check size={12} /> {isKept ? "Kept" : "Keep this"}
        </Pill>
      </footer>
    </article>
  );
}

export default function Compare({ fanOut }: { fanOut: string }) {
  const group = useApp((s) => s.links.fanOuts.find((f) => f.id === fanOut));
  const links = useApp((s) => s.links.links);
  if (!group) {
    return (
      <main className="flex min-w-0 flex-1 flex-col" aria-label="Compare" data-focus-area="main">
        <ViewHeader title="Compare" />
        <p className="px-6 text-callout text-fg-muted">This fan-out is no longer kept.</p>
      </main>
    );
  }
  const shown = group.links.flatMap((id) => links.find((l) => l.id === id) ?? []);
  return (
    <main className="flex min-w-0 flex-1 flex-col" aria-label="Compare" data-focus-area="main">
      <ViewHeader title={`Compare · ${group.title}`}>
        <Pill onClick={() => selectThread(group.orchestrator)}>Back to the thread</Pill>
      </ViewHeader>
      <p className="selectable mx-4 mb-3 line-clamp-2 text-callout text-fg-muted">{group.prompt}</p>
      <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto px-4 pb-4">
        {shown.map((l) => (
          <CompareCard key={l.id} link={l} fanOut={group.id} kept={group.kept} />
        ))}
      </div>
    </main>
  );
}
