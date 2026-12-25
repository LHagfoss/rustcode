import { Dialog } from "radix-ui";
import { type ReactNode, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { LINK_AGENT_STATE } from "../state/delegates";
import { failureSummary, failureText } from "../state/failureText";
import { dismissLink, stateOf, stopDelegate } from "../state/host";
import {
  isActive,
  LINK_LABEL,
  type LinkState,
  linkStatusText,
  linkThreads,
  matchesLink,
} from "../state/orchestration";
import { type AppState, peekThread, selectThread, useApp } from "../state/store";
import type { ToolItem } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { useAvailableThread } from "../state/threadMachines";
import { sessionById, statusOf } from "../state/threadStatus";
import type { ThreadAction } from "../state/transcriptDelegates";
import { recordedWake } from "../state/wakeNotice";
import { AgentTip } from "./AgentViews";
import { HarnessIcon } from "./HarnessIcon";
import { ArrowUpRight, Bot, Check, Layers, PanelRight, X } from "./icons";
import { LinkStateIcon } from "./Links";
import { cx, Tooltip } from "./primitives";
import { activityButton, RowChevron, RowMark, stepDetail } from "./TranscriptParts";

type State = LinkState | "starting" | "started" | "unknown";
const labels: Record<State, string> = {
  ...LINK_LABEL,
  interrupted: "Stopped",
  starting: "Starting",
  started: "Started",
  unknown: "Unknown",
};
const tipStates = { ...LINK_AGENT_STATE, starting: "working", started: "done", unknown: undefined } as const;
const summaryOrder: State[] = [
  "needs_user",
  "failed",
  "unknown",
  "working",
  "queued",
  "starting",
  "interrupted",
  "started",
  "done",
];

function isLinkState(state: State): state is LinkState {
  return state !== "starting" && state !== "started" && state !== "unknown";
}

function actionState(s: AppState, action: ThreadAction): State {
  if (action.link) return stateOf(s, action.link);
  if (action.outcome) return action.outcome;
  if (action.target) {
    const status = statusOf(s, action.target);
    if (status === "needs_input") return "needs_user";
    if (status === "running") return "working";
    if (status === "stalled") return "interrupted";
    if (status === "done" || status === "review" || !action.launch) return "done";
    return "started";
  }
  if (action.launch === "unknown") return "unknown";
  if (action.launch === "starting") return "starting";
  return action.launch === "interrupted" ? "interrupted" : "failed";
}

function useEntries(actions: ThreadAction[]) {
  const sessions = useApp((s) => s.sessions);
  const names = useApp((s) => s.machineNames);
  const states = useApp(useShallow((s) => actions.map((action) => actionState(s, action))));
  const links = actions.flatMap((a) => (a.link ? [a.link] : []));
  const linked = linkThreads(
    links,
    states.filter((state, i): state is LinkState => !!actions[i]?.link && isLinkState(state)),
  );
  const targets = new Map(linked.map((t) => [t.target, t]));
  const entries = new Map<string, ThreadAction & { title: string; state: State }>();
  for (const [i, action] of actions.entries()) {
    const target = action.link?.target ?? action.target;
    const key = target ? `thread:${target}` : `call:${action.id}`;
    const previous = entries.get(key);
    const group = target ? targets.get(target) : undefined;
    const link = group?.link;
    const session = sessionById({ sessions }, target);
    const host = action.machine || link?.machine || (target && splitThreadKey(target).host);
    const name = host && (names[host] ?? names[host.toLowerCase()] ?? host);
    entries.delete(key);
    entries.set(key, {
      ...action,
      target,
      link,
      title: session?.title || link?.targetTitle || action.title || previous?.title || "Thread",
      harness: link?.harness ?? session?.harness ?? action.harness ?? previous?.harness,
      state: group?.state ?? states[i]!,
      machine: name && /^[a-f0-9]{32}$/i.test(name) ? "Remote machine" : name || previous?.machine,
    });
  }
  return [...entries.values()];
}

type Entry = ReturnType<typeof useEntries>[number];

function Mark({ entry }: { entry: Entry }) {
  return entry.harness ? (
    <HarnessIcon id={entry.harness} size={16} />
  ) : (
    <Bot size={16} className="text-fg-muted" />
  );
}

function Status({ state }: { state: State }) {
  return (
    <span
      className={cx(
        "flex min-w-20 shrink-0 items-center gap-1.5 whitespace-nowrap text-caption @max-sm:col-start-1 @max-sm:row-start-2 @max-sm:ml-8",
        state === "failed" ? "text-danger" : state === "needs_user" ? "text-warning" : "text-fg-muted",
      )}
    >
      {state === "unknown" ? null : state === "started" ? (
        <ArrowUpRight size={13} />
      ) : state === "done" ? (
        <Check size={13} className="text-success" />
      ) : (
        <LinkStateIcon state={state === "starting" ? "working" : state} size={13} />
      )}
      {labels[state]}
    </span>
  );
}

const control = "rc-icon-button flex size-6";

function ThreadButton({ entry, onInspect }: { entry: Entry; onInspect: (id: string) => void }) {
  const target = useAvailableThread(entry.target);
  const { title, link, state } = entry;
  const items = useApp((s) =>
    state === "failed" && link?.notifiedAt !== undefined ? s.threads[link.orchestrator]?.items : undefined,
  );
  const reason = useMemo(() => {
    if (state !== "failed" || entry.outcome) return;
    if (!link) return entry.detail;
    const text = failureText(link) ?? failureSummary(link.answer);
    if (items && text && link.id && link.target) {
      const start = items.findLastIndex((item) => item.kind === "tool" && item.id === entry.id);
      for (let i = start + 1; start >= 0 && i < items.length; i++) {
        const item = items[i]!;
        if (item.kind !== "user" || !item.wake) continue;
        const wake = recordedWake(item);
        const child = wake?.finished[0];
        if (
          wake?.reason === text &&
          child?.state === "failed" &&
          child.linkId &&
          matchesLink(link, child.linkId, child.target)
        )
          return;
      }
    }
    return text;
  }, [state, entry.outcome, entry.detail, entry.id, link, items]);
  const status =
    link && isLinkState(state)
      ? state === "failed"
        ? "Failed"
        : linkStatusText(link, state)
      : state === "started" || entry.check
        ? entry.status
        : labels[state];
  const tip = (
    <AgentTip
      title={title}
      state={tipStates[state]}
      status={status}
      harness={link?.harnessName ? undefined : entry.harness}
      meta={[link?.harnessName, entry.machine].filter(Boolean).join(" · ")}
      task={reason ?? link?.message ?? entry.detail}
      events={link?.events}
    />
  );
  const row = "flex min-w-0 flex-1 items-center gap-2 rounded-chip text-left text-callout text-fg-muted";
  const body = (
    <>
      <RowMark>
        <Mark entry={entry} />
      </RowMark>
      <span className="min-w-0">
        <span className="line-clamp-2 [overflow-wrap:anywhere]">{title}</span>
        {reason && <span className="line-clamp-2 text-caption [overflow-wrap:anywhere]">{reason}</span>}
      </span>
    </>
  );
  return (
    <div className="group/thread relative -ml-1.5 flex min-w-0 items-center gap-x-2 rounded-chip py-0.5 pl-1.5 hover:bg-fill-subtle focus-within:bg-fill-subtle @max-sm:grid @max-sm:grid-cols-[minmax(0,1fr)_auto]">
      <Tooltip label={tip}>
        {target || entry.check ? (
          <button
            type="button"
            className={cx(row, "after:absolute after:inset-0 hover:text-fg focus-visible:text-fg")}
            aria-label={`${target ? "Open" : "Inspect"} ${title}, ${status ?? labels[state]}${reason ? ` · ${reason}` : ""}`}
            onClick={() => (target ? selectThread(target) : onInspect(entry.id))}
          >
            {body}
          </button>
        ) : (
          <span className={row}>{body}</span>
        )}
      </Tooltip>
      {link && (
        <div className="pointer-events-none relative flex shrink-0 items-center opacity-0 @max-sm:col-start-2 @max-sm:row-span-2 group-hover/thread:pointer-events-auto group-hover/thread:opacity-100 group-focus-within/thread:pointer-events-auto group-focus-within/thread:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
          {target && (
            <Tooltip label="Show beside this thread">
              <button
                type="button"
                aria-label="Show beside this thread"
                onClick={() => peekThread(target)}
                className={control}
              >
                <PanelRight size={13} />
              </button>
            </Tooltip>
          )}
          {isLinkState(state) && isActive(state) && (
            <Tooltip label="Stop this work in that thread">
              <button
                type="button"
                aria-label={`Stop ${title}`}
                onClick={() => void stopDelegate(link.orchestrator, link.target)}
                className={control}
              >
                <X size={13} />
              </button>
            </Tooltip>
          )}
          {isLinkState(state) && !isActive(state) && (
            <Tooltip label="Remove">
              <button
                type="button"
                aria-label={`Remove ${title}`}
                onClick={() => dismissLink(link.id, link.target)}
                className={control}
              >
                <X size={13} />
              </button>
            </Tooltip>
          )}
        </div>
      )}
      <Status state={state} />
    </div>
  );
}

export function StartedThreadsRow({
  actions,
  Detail,
}: {
  actions: ThreadAction[];
  Detail: (props: { item: ToolItem }) => ReactNode;
}) {
  const entries = useEntries(actions);
  const [open, setOpen] = useState(false);
  const [inspect, setInspect] = useState<string>();
  const latest = entries.at(-1);
  if (!latest) return null;
  const selected = inspect ? entries.find((e) => e.id === inspect) : undefined;
  const counts = new Map<State, number>();
  for (const { state } of entries) {
    const group = state === "cancelled" ? "interrupted" : state;
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  const isDelegate = (entry: Entry) => entry.link || entry.outcome;
  const noun =
    entries.some(isDelegate) && entries.every((entry) => isDelegate(entry) || !entry.target)
      ? "delegates"
      : "threads";
  const settled = counts.has("done") && entries.every(({ state }) => isLinkState(state) && !isActive(state));
  const started =
    settled && entries.every((entry) => entry.link?.started || entry.outcome || entry.launch === "started");
  return (
    <div className="@container w-full min-w-0 max-w-md">
      {entries.length === 1 ? (
        <ThreadButton entry={latest} onInspect={setInspect} />
      ) : (
        <>
          <button
            type="button"
            className={cx(activityButton, "text-fg-muted hover:text-fg")}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <RowMark>
              <Layers size={16} />
            </RowMark>
            <span className="min-w-0">
              {started && "Started "}
              <span className="whitespace-nowrap">
                {entries.length} {noun}
              </span>
              {summaryOrder.map((state) => {
                if (state === "done" && started) return null;
                const label = labels[state];
                const count = counts.get(state);
                return count ? (
                  <span
                    key={state}
                    className={cx(
                      state === "failed" && "text-danger",
                      state === "needs_user" && "text-warning",
                    )}
                  >
                    {counts.size > 1 && <span className="text-fg-faint"> · </span>}
                    <span className="whitespace-nowrap">
                      {counts.size > 1 ? count : null}{" "}
                      {state === "needs_user" && count > 1 ? "need you" : label.toLowerCase()}
                    </span>
                  </span>
                ) : null;
              })}
            </span>
            <RowChevron open={open} />
          </button>
          {open && (
            <div className={stepDetail}>
              {entries.map((entry) => (
                <ThreadButton key={entry.id} entry={entry} onInspect={setInspect} />
              ))}
            </div>
          )}
        </>
      )}
      {selected?.check && (
        <Dialog.Root open onOpenChange={() => setInspect(undefined)}>
          <Dialog.Portal>
            <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
            <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-4">
              <Dialog.Content className="elevated pointer-events-auto max-h-[80vh] w-full max-w-xl overflow-auto p-4">
                <div className="flex items-center gap-2">
                  <Dialog.Title className="min-w-0 flex-1 truncate font-semibold">
                    {selected.title}
                  </Dialog.Title>
                  <Dialog.Close className={control} aria-label="Close">
                    <X size={14} />
                  </Dialog.Close>
                </div>
                <Dialog.Description className="mb-3 text-fg-muted text-callout">
                  {selected.status}
                </Dialog.Description>
                <Detail item={selected.check} />
              </Dialog.Content>
            </div>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </div>
  );
}
