import { Dialog } from "radix-ui";
import { lazy, Suspense, useEffect, useMemo } from "react";
import { agentActive, agentElapsed, type SubagentInfo, spawnedAgentId } from "../acp/rustcode";
import { isImeEvent } from "../lib/ime";
import { useNow } from "../lib/useNow";
import { runningAgents, runningSubagents, typicalRun } from "../state/delegates";
import { linksOf, resolveGrant, stateOf, stopLink, verb } from "../state/host";
import { type GrantAsk, isActive, type Link, type LinkState, linkStatusText } from "../state/orchestration";
import { modeLabel } from "../state/permissions";
import { selectThread, useApp } from "../state/store";
import { formatDuration } from "../state/thread";
import { TranscriptPair } from "./TranscriptParts";

const AgentRow = lazy(() => import("./AgentViews").then((m) => ({ default: m.AgentRow })));

import {
  CircleCheck,
  CircleX,
  Clock,
  CornerDownRight,
  GitBranch,
  Hand,
  Laptop,
  LoaderCircle,
  PauseCircle,
  X,
} from "./icons";
import { cx, Pill, Tooltip } from "./primitives";

const NO_AGENTS: SubagentInfo[] = [];

const ICON: Record<LinkState, typeof Clock> = {
  queued: Clock,
  working: LoaderCircle,
  needs_user: Hand,
  done: CircleCheck,
  failed: CircleX,
  cancelled: PauseCircle,
  interrupted: PauseCircle,
};

const TINT: Partial<Record<LinkState, string>> = {
  needs_user: "text-warning",
  done: "text-success",
  failed: "text-danger",
  working: "text-accent",
};

/** A link's state as a small icon: the chips, the popover and a tool row all read it the same way. */
export function LinkStateIcon({ state, size = 12 }: { state: LinkState; size?: number }) {
  const Icon = ICON[state];
  return (
    <Icon size={size} className={cx(TINT[state] ?? "text-fg-muted", state === "working" && "animate-spin")} />
  );
}

export function LinkedThreads({ threadId }: { threadId: string }) {
  const book = useApp((s) => s.links);
  const items = useApp((s) => s.threads[threadId]?.items);
  const { drivenBy } = linksOf(book, threadId);
  const agents = useApp((s) => s.agents[threadId] ?? NO_AGENTS);
  const natives = useMemo(() => runningSubagents(items ?? []), [items]);
  // RustCode's own subagents: a live `spawn_agent` call already draws its
  // agent (`SubagentRow` reads `_rustcode/agents` for it), so only those whose
  // call returned at launch are left to add here.
  const builtins = useMemo(() => {
    const drawn = new Set(
      natives.flatMap(({ item }) => {
        const id = item.title === "spawn_agent" ? spawnedAgentId(item.output) : undefined;
        return id === undefined ? [] : [id];
      }),
    );
    return runningAgents(agents).filter((agent) => !drawn.has(agent.id));
  }, [agents, natives]);
  if (!drivenBy && !builtins.length) return null;
  return (
    <div className="flex w-full max-w-xl flex-col gap-0.5">
      {drivenBy && <WorkingFor link={drivenBy} />}
      {builtins.length > 0 && (
        // Capped and scrolled on its own: a long run of agents stops growing over the chat.
        <div className="flex max-h-[min(320px,45vh)] flex-col gap-0.5 overflow-y-auto">
          <Suspense fallback={null}>
            {builtins.map((agent) => (
              <BuiltinAgentRow key={agent.id} agent={agent} threadId={threadId} />
            ))}
          </Suspense>
        </div>
      )}
    </div>
  );
}

/** One of RustCode's own subagents at work, as the same row every agent gets. */
function BuiltinAgentRow({ agent, threadId }: { agent: SubagentInfo; threadId: string }) {
  const harness = useApp((s) => s.threads[threadId]?.harness?.id);
  const now = useNow(agentActive(agent));
  return (
    <AgentRow
      harness={harness}
      state="working"
      title={agent.name}
      detail={agent.task.split("\n")[0]}
      elapsed={agentElapsed(agent, now)}
      label={`${agent.name}: ${agent.task}`}
      showWord={false}
    />
  );
}

function WorkingFor({ link }: { link: Link }) {
  const state = useApp((s) => stateOf(s, link));
  return (
    <div className="flex min-w-0 items-start gap-2 py-1 rc-in">
      <button
        type="button"
        className="min-w-0 hover:underline"
        onClick={() => selectThread(link.orchestrator)}
        aria-label={`Open parent thread ${link.orchestratorTitle}`}
      >
        <TranscriptPair icon={<CornerDownRight size={16} />} title={link.orchestratorTitle}>
          Parent thread · <LinkStateIcon state={state} /> {linkStatusText(link, state)}{" "}
          <LinkDuration link={link} state={state} />
        </TranscriptPair>
      </button>
      <Tooltip label="Stop the work that thread gave this one; your own messages are not affected">
        <button
          type="button"
          aria-label="Stop delegated work"
          className="rc-icon-button flex size-6 shrink-0 items-center justify-center"
          onClick={() => void stopLink(link.id, link.target)}
        >
          <X size={14} />
        </button>
      </Tooltip>
    </div>
  );
}

/**
 * What a start will do, as a plan rather than a paragraph: one row per agent it starts (with how
 * long a delegate there usually works, read from the ones that finished), where it works, at what
 * access, and what happens when it is done. Nothing starts until the user says so: a start is an
 * approval, so the card never counts down to one on its own.
 */
function StartPlan({ grant }: { grant: GrantAsk }) {
  const links = useApp((s) => s.links.links);
  const agents = grant.harnesses?.length ? grant.harnesses : ["The default agent"];
  const typical = useMemo(() => agents.map((label) => typicalRun(label, links)), [agents, links]);
  const row = "flex items-baseline justify-between gap-3 py-1.5";
  return (
    <div className="flex flex-col divide-y divide-border/60 text-callout">
      {agents.map((label, i) => (
        <div key={label} className={row}>
          <span className="shrink-0 text-fg-muted">{i === 0 ? "Runs on" : ""}</span>
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 truncate font-medium text-fg">{label}</span>
            {typical[i] && (
              <Tooltip label={`The median of ${typical[i]!.runs} delegates that finished there`}>
                <span className="shrink-0 text-caption text-fg-faint tabular">
                  usually {formatDuration(typical[i]!.ms)}
                </span>
              </Tooltip>
            )}
          </span>
        </div>
      ))}
      <div className={row}>
        <span className="shrink-0 text-fg-muted">Works in</span>
        <span className="min-w-0 truncate text-fg">
          {grant.worktree ? (agents.length > 1 ? "A worktree each" : "Its own worktree") : "This checkout"}
        </span>
      </div>
      <div className={row}>
        <span className="shrink-0 text-fg-muted">Access</span>
        <span className="min-w-0 truncate text-fg">
          {modeLabel(grant.access ?? "ask")}
          {grant.standalone ? "" : ", never more than this thread"}
        </span>
      </div>
      <div className={row}>
        <span className="shrink-0 text-fg-muted">When done</span>
        <span className="min-w-0 truncate text-fg">
          {grant.standalone ? "A thread of yours; nothing comes back here" : "Reports back to this thread"}
        </span>
      </div>
    </div>
  );
}

/** A thread asking whether it may reach another one: Allow for This Thread, Allow Once, Don't Allow. */
export function GrantDialog() {
  const grant = useApp((s) => s.grant);
  useEffect(() => {
    if (!grant) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isImeEvent(e)) resolveGrant("deny");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [grant]);
  if (!grant) return null;
  const starts = grant.kind === "start" || grant.kind === "fan_out";
  return (
    <Dialog.Root open onOpenChange={(open) => !open && resolveGrant("deny")}>
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <Dialog.Content
          aria-describedby={undefined}
          className="elevated fixed top-1/2 left-1/2 z-50 flex w-[min(460px,calc(100vw-48px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 p-5"
        >
          <Dialog.Title className="font-semibold text-body wrap-anywhere">
            “{grant.callerTitle}” wants to {verb(grant)}
          </Dialog.Title>
          <div className="flex flex-col gap-1.5 text-callout text-fg-muted">
            {starts && <StartPlan grant={grant} />}
            {grant.kind === "message" && (
              <span>The message arrives in that thread as yours would, headed with where it is from.</span>
            )}
            {grant.machine && (
              <span className="flex items-center gap-1.5 text-warning">
                <Laptop size={12} /> On {grant.machine}, not this computer
              </span>
            )}
            {grant.fromMachine && (
              <span className="flex items-center gap-1.5 text-warning">
                <Laptop size={12} /> From {grant.fromMachine}, controlling this computer
              </span>
            )}
            {grant.sensitive && <span className="text-warning">Sensitive apps ask every time.</span>}
            {grant.project && (
              <span className="flex items-center gap-1.5 text-warning">
                <GitBranch size={12} /> In another project: {grant.project}
              </span>
            )}
          </div>
          <pre className="selectable m-0 max-h-[180px] overflow-auto rounded-lg bg-fill-subtle p-3 font-sans text-callout whitespace-pre-wrap">
            {grant.detail}
          </pre>
          <div className="flex flex-wrap justify-end gap-2">
            <Pill onClick={() => resolveGrant("deny")}>{starts ? "Don’t Start" : "Don’t Allow"}</Pill>
            <Pill prominent={grant.onceOnly} onClick={() => resolveGrant("once")}>
              {grant.onceOnly
                ? grant.kind === "desktop"
                  ? "Allow Once"
                  : "Create loop"
                : starts
                  ? "Start"
                  : "Allow Once"}
            </Pill>
            {!grant.onceOnly && (
              <Pill prominent autoFocus onClick={() => resolveGrant("always")}>
                {grant.kind === "desktop"
                  ? `Allow ${grant.target} for This Thread`
                  : starts
                    ? "Start, and Allow for This Thread"
                    : "Allow for This Thread"}
              </Pill>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function LinkDuration({ link, state }: { link: Link; state: LinkState }) {
  const active = isActive(state);
  const now = useNow(active);
  const end = active ? now : link.settledAt;
  return end && end > link.createdAt ? (
    <span className="whitespace-nowrap">· {formatDuration(end - link.createdAt)}</span>
  ) : null;
}
