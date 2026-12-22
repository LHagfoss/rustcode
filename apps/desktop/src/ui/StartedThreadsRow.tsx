import { Dialog, Popover } from "radix-ui";
import { type ReactNode, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { LINK_AGENT_STATE } from "../state/delegates";
import { failureText } from "../state/failureText";
import { dismissLink, stateOf, stopDelegate } from "../state/host";
import { isActive, type LinkState, linkCounts, linkStatusText, linkThreads } from "../state/orchestration";
import { type AppState, peekThread, selectThread, useApp } from "../state/store";
import type { ThreadAction, ToolItem } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { sessionById, statusOf } from "../state/threadStatus";
import { AgentTip } from "./AgentViews";
import { HarnessIcon } from "./HarnessIcon";
import { ArrowUpRight, Bot, Check, PanelRight, X } from "./icons";
import { LinkStateIcon } from "./Links";
import { cx, menuLabel, menuSurface, surfaceCollisionPadding, Tooltip } from "./primitives";
import { agentCard } from "./TranscriptParts";

type State = LinkState | "started";
const labels: Record<State, string> = {
  working: "Working",
  queued: "Working",
  done: "Done",
  needs_user: "Needs you",
  cancelled: "Stopped",
  interrupted: "Stopped",
  failed: "Failed",
  started: "Started",
};
const priority: State[] = [
  "needs_user",
  "failed",
  "working",
  "queued",
  "interrupted",
  "cancelled",
  "started",
  "done",
];

function actionState(s: AppState, action: ThreadAction): State {
  if (action.link) return stateOf(s, action.link);
  if (action.target) {
    const status = statusOf(s, action.target);
    if (status === "needs_input") return "needs_user";
    if (status === "running") return "working";
    if (status === "stalled") return "interrupted";
    if (status === "done" || status === "review" || !action.launch) return "done";
    return "started";
  }
  if (action.launch === "starting") return "working";
  return action.launch === "interrupted" ? "interrupted" : "failed";
}

function useEntries(actions: ThreadAction[]) {
  const sessions = useApp((s) => s.sessions);
  const names = useApp((s) => s.machineNames);
  const states = useApp(useShallow((s) => actions.map((action) => actionState(s, action))));
  const links = actions.flatMap((a) => (a.link ? [a.link] : []));
  const linked = linkThreads(
    links,
    states.filter((state, i): state is LinkState => !!actions[i]?.link && state !== "started"),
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
        "flex shrink-0 items-center gap-1.5 text-caption text-fg-muted",
        state === "failed" && "text-danger",
        state === "needs_user" && "text-warning",
      )}
    >
      {state === "started" ? (
        <ArrowUpRight size={13} />
      ) : state === "done" ? (
        <Check size={14} className="text-success" />
      ) : (
        <LinkStateIcon state={state} size={13} />
      )}
      {labels[state]}
    </span>
  );
}

const control =
  "flex size-6 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg";

function ThreadButton({ entry, summary, onOpen }: { entry: Entry; summary?: State; onOpen: () => void }) {
  const { title, link, state } = entry;
  const status =
    link && state !== "started"
      ? linkStatusText(link, state)
      : state === "started" || entry.check
        ? entry.status
        : labels[state];
  const tip = (
    <AgentTip
      title={title}
      state={state === "started" ? "done" : LINK_AGENT_STATE[state]}
      status={status}
      meta={[entry.harness, entry.machine].filter(Boolean).join(" · ")}
      task={link && state === "failed" ? failureText(link) : (link?.message ?? entry.detail)}
      events={link?.events}
    />
  );
  return (
    <div className="group flex min-w-0 flex-1 items-center gap-2">
      <Tooltip label={tip}>
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-2 text-left text-callout hover:text-fg-muted"
          aria-label={`${entry.target ? "Open" : "Inspect"} ${title}, ${status ?? labels[state]}`}
          onClick={onOpen}
        >
          {!summary && <Mark entry={entry} />}
          <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
        </button>
      </Tooltip>
      {link && (
        <div className="hidden shrink-0 items-center group-hover:flex group-focus-within:flex pointer-coarse:flex">
          <Tooltip label="Show beside this thread">
            <button
              type="button"
              aria-label="Show beside this thread"
              onClick={() => peekThread(link.target)}
              className={control}
            >
              <PanelRight size={13} />
            </button>
          </Tooltip>
          {state !== "started" && isActive(state) && (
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
          {state !== "started" && !isActive(state) && (
            <Tooltip label="Remove">
              <button
                type="button"
                aria-label={`Remove ${title}`}
                onClick={() => dismissLink(link.id)}
                className={control}
              >
                <X size={13} />
              </button>
            </Tooltip>
          )}
        </div>
      )}
      <Status state={summary ?? state} />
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
  const summary = priority.find((state) => entries.some((e) => e.state === state))!;
  const { needs, failed } = linkCounts(
    entries.slice(0, -1).flatMap((e) => (e.state === "started" ? [] : [e.state])),
  );
  const alerts = [needs && `${needs} ${needs === 1 ? "needs" : "need"} you`, failed && `${failed} failed`]
    .filter(Boolean)
    .join(", ");
  const show = (entry: Entry) => {
    setOpen(false);
    if (entry.target) selectThread(entry.target);
    else setInspect(entry.id);
  };
  return (
    <div className={cx(agentCard, "flex min-h-10 items-center gap-2 px-3")}>
      {entries.length === 1 ? (
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-fill">
          <Mark entry={latest} />
        </span>
      ) : (
        <Popover.Root open={open} onOpenChange={setOpen}>
          <Popover.Trigger
            aria-label={`Other threads, ${entries.length} total`}
            aria-description={alerts || undefined}
            className="flex h-10 shrink-0 items-center rounded-md"
          >
            {entries.length > 4 && (
              <span className="mr-1 text-caption text-fg-muted">+{entries.length - 4}</span>
            )}
            <span aria-hidden className="flex items-center -space-x-1">
              {entries.slice(-4).map((entry) => (
                <span
                  key={entry.id}
                  className="relative flex size-4 rounded-full bg-surface ring-2 ring-surface"
                >
                  <Mark entry={entry} />
                </span>
              ))}
            </span>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                if (event.currentTarget instanceof HTMLElement)
                  event.currentTarget.focus({ preventScroll: true });
              }}
              align="start"
              sideOffset={4}
              collisionPadding={surfaceCollisionPadding}
              aria-label="Other threads"
              className={cx(menuSurface, "w-[404px] outline-none")}
            >
              <div className={menuLabel}>Other threads</div>
              {entries
                .slice(0, -1)
                .reverse()
                .map((entry) => (
                  <div
                    key={entry.id}
                    className="rounded-menu-item px-2 hover:bg-fill-subtle focus-within:bg-fill-subtle"
                  >
                    <ThreadButton entry={entry} onOpen={() => show(entry)} />
                  </div>
                ))}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      )}
      <ThreadButton entry={latest} summary={summary} onOpen={() => show(latest)} />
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
