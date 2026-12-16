import { useEffect, useRef, useState } from "react";
import { displayPath, projectName } from "../acp/types";
import { observeSize } from "../lib/resize";
import { offlineNotice } from "../state/machineCache";
import { hasPendingChange, useOutbox } from "../state/machineOutbox";
import { offlineSinceLabel, useMachineReconnecting, useMachines } from "../state/machines";
import {
  refreshSessions,
  repairThread,
  retryThread,
  seeFailure,
  statusOf,
  useApp,
  useMachineOfThread,
  useThreadOffline,
  worktreeOf,
} from "../state/store";
import { isLoading, openError, type ThreadState } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { AttentionCard, ResolvedApprovalBar } from "../ui/AttentionCards";
import { ChevronLeft, FileDiff, ListChecks } from "../ui/icons";
import { MoreHorizontal } from "../ui/iconsExtra";
import { ProjectMark } from "../ui/ProjectMark";
import { Callout, Pill, Skeleton } from "../ui/primitives";
import { Transcript } from "../ui/Transcript";
import { MobileComposer } from "./MobileComposer";
import { mobileStatusLabel } from "./mobileState";

/** Touch-first conversation screen reusing desktop's streaming Transcript and AttentionCard. */
export function MobileThreadView({
  thread,
  onBack,
  onOpenChanges,
  onOpenPlan,
  onOpenModelSheet,
  onOpenActions,
}: {
  thread?: ThreadState;
  onBack: () => void;
  onOpenChanges: () => void;
  onOpenPlan: () => void;
  onOpenModelSheet: () => void;
  onOpenActions: () => void;
}) {
  const projectCwd = useApp((s) => s.projectCwd);
  const newHost = useApp((s) => s.newThreadHost);
  const machineNames = useApp((s) => s.machineNames);
  const session = useApp((s) => (thread ? s.sessions.find((item) => item.id === thread.id) : undefined));
  const status = useApp((s) => (thread ? statusOf(s, thread.id) : "idle"));
  const repo = useApp((s) => (thread ? worktreeOf(s, thread.id)?.repo : undefined));
  const resolved = useApp((s) => (thread ? s.resolvedApprovals[thread.id] : undefined));
  const offline = useThreadOffline(thread?.id);
  const offMachine = useMachineOfThread(thread?.id);
  const offReconnecting = useMachineReconnecting(thread ? splitThreadKey(thread.id).host : "");
  const offSince = useMachines((s) =>
    thread ? offlineSinceLabel(s.offlineSince[splitThreadKey(thread.id).host]) : undefined,
  );
  const offUnsynced = useOutbox((o) => Boolean(thread && hasPendingChange(o.byHost, thread.id)));

  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [footHeight, setFootHeight] = useState(132);
  const footRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const node = footRef.current;
    if (!node) return;
    const measure = () => setFootHeight(Math.max(100, Math.round(node.getBoundingClientRect().height)));
    measure();
    return observeSize(node, measure);
  }, []);

  const title = thread ? (thread.title ?? session?.title ?? "Untitled thread") : "New thread";
  const cwd = thread?.cwd ?? projectCwd;
  const project = cwd ? projectName(repo || cwd) : "No folder";
  const host = thread ? splitThreadKey(thread.id).host : newHost;
  const machineLabel = host ? (machineNames[host] ?? host) : undefined;

  const ownRequest = thread?.permissions[0] ?? thread?.followUpQuestion;
  const rawError = thread ? (openError(thread) ?? thread.error) : undefined;
  const shownError = rawError && rawError !== dismissedError ? rawError : undefined;
  const planTotal = thread?.plan.length ?? 0;
  const planDone = thread ? thread.plan.filter((step) => step.status === "completed").length : 0;

  return (
    <div className="rc-m-screen-in flex min-h-0 flex-1 flex-col bg-bg">
      <header className="rc-m-safe-top rule-b flex shrink-0 items-center gap-2 bg-bg px-2 pb-2">
        <button
          type="button"
          aria-label="Back to threads"
          onClick={onBack}
          className="rc-m-tap flex size-10 shrink-0 items-center justify-center rounded-full text-fg-muted active:bg-fill-strong active:text-fg"
        >
          <ChevronLeft size={18} />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate font-semibold text-body text-fg">{title}</h1>
          <div className="flex items-center gap-1.5 text-caption text-fg-muted">
            <span className="truncate">{project}</span>
            {machineLabel && (
              <>
                <span aria-hidden>·</span>
                <span className="truncate">{machineLabel}</span>
              </>
            )}
            {thread && status !== "idle" && (
              <>
                <span aria-hidden>·</span>
                <span className="shrink-0 font-medium text-fg">{mobileStatusLabel(status)}</span>
              </>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {planTotal > 0 && (
            <Pill quiet size="sm" onClick={onOpenPlan} className="h-8 px-2 tabular">
              <ListChecks size={13} />
              <span>
                {planDone}/{planTotal}
              </span>
            </Pill>
          )}
          {thread && (
            <button
              type="button"
              aria-label="View changes"
              onClick={onOpenChanges}
              className="rc-m-tap flex size-9 items-center justify-center rounded-full text-fg-muted active:bg-fill-strong active:text-fg"
            >
              <FileDiff size={16} />
            </button>
          )}
          {thread && (
            <button
              type="button"
              aria-label="Thread actions"
              onClick={onOpenActions}
              className="rc-m-tap flex size-9 items-center justify-center rounded-full text-fg-muted active:bg-fill-strong active:text-fg"
            >
              <MoreHorizontal size={16} />
            </button>
          )}
        </div>
      </header>

      <div className="rc-mobile-transcript relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {thread && !isLoading(thread) ? (
          <Transcript key={thread.id} thread={thread} bottomInset={footHeight + 16} topInset={12} />
        ) : thread && isLoading(thread) ? (
          <div className="flex flex-1 flex-col gap-4 px-4 pt-6">
            <Skeleton className="ml-auto h-10 w-3/4 rounded-2xl" />
            <Skeleton className="h-4 w-5/6 rounded-md" />
            <Skeleton className="h-4 w-2/3 rounded-md" />
            <Skeleton className="h-24 w-full rounded-xl" />
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <ProjectMark name={project} />
            <h2 className="font-semibold text-title2 text-fg">{project}</h2>
            {cwd && (
              <p className="max-w-full truncate font-mono text-caption text-fg-faint">{displayPath(cwd)}</p>
            )}
            {machineLabel && <p className="text-caption text-fg-muted">Running on {machineLabel}</p>}
            <p className="max-w-[280px] text-callout text-fg-muted">
              Ask a question, describe a fix, or attach a screenshot below to start a thread.
            </p>
          </div>
        )}
      </div>

      <div ref={footRef} className="flex shrink-0 flex-col bg-bg">
        {(offline || shownError || ownRequest || resolved) && (
          <div className="flex flex-col gap-2 px-3 pt-2">
            {thread && offline && (
              <Callout floating>
                {offlineNotice({
                  machine: offMachine,
                  since: offSince,
                  reconnecting: offReconnecting,
                  hasCopy: Boolean(thread.items.length),
                  unsynced: offUnsynced,
                })}
              </Callout>
            )}
            {shownError && (
              <div className="flex flex-col gap-2 rounded-xl bg-danger/10 px-3 py-3 text-callout text-fg">
                <p className="wrap-anywhere text-callout text-danger">{shownError}</p>
                <div className="flex items-center justify-end gap-2">
                  <Pill
                    quiet
                    size="sm"
                    onClick={() => {
                      setDismissedError(shownError);
                      if (thread) seeFailure(thread.id);
                      void refreshSessions();
                    }}
                  >
                    Dismiss
                  </Pill>
                  {thread && (
                    <Pill
                      prominent
                      size="sm"
                      onClick={() => {
                        setDismissedError(null);
                        if (shownError.startsWith("Could not open this thread")) {
                          void repairThread(thread.id);
                        } else {
                          void retryThread(thread.id);
                        }
                      }}
                    >
                      {shownError.startsWith("Could not open this thread") ? "Repair" : "Retry"}
                    </Pill>
                  )}
                </div>
              </div>
            )}
            {ownRequest && !offline && (
              <div className="rc-mobile-attention">
                <AttentionCard
                  request={ownRequest}
                  pending={thread?.permissions.filter((p) => !p.question).length ?? 1}
                  project={thread?.cwd}
                />
              </div>
            )}
            {!ownRequest && resolved && <ResolvedApprovalBar approval={resolved} />}
          </div>
        )}

        <MobileComposer thread={thread} onOpenModelSheet={onOpenModelSheet} />
      </div>
    </div>
  );
}
