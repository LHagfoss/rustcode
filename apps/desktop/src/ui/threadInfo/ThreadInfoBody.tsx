import { useEffect, useState } from "react";
import { openPath } from "../../lib/native";
import { appPlatform, fileManagerName } from "../../lib/platform";
import { autoCompactThresholdFor } from "../../state/autoCompactRun";
import { openSettings, showPanel, submit, useApp } from "../../state/store";
import { relativeAge } from "../../state/threadFormat";
import { DelegatePreview } from "../DelegateTree";
import { HarnessIcon } from "../HarnessIcon";
import { Check, ChevronRight, CircleAlert, GitBranch, Laptop } from "../icons";
import { MachineStatsPopover } from "../MachineStatsCard";
import {
  FOLDED_EVENT,
  isFolded as isFoldedOf,
  type OverviewSection,
  readFolded,
  toggleFolded,
  writeFolded,
} from "../overview";
import { ProjectMark } from "../ProjectMark";
import { cx, Pill, Tooltip } from "../primitives";
import { DiffCount } from "../Rows";
import { StatusIcon } from "../Status";
import { Property, PullsSection, Section, TurnsSection } from "../ThreadDetails";
import { ThreadPortsSection } from "../ThreadPorts";
import { PlanWindow } from "../ThreadUsage";
import { rateValue } from "../threadRates";
import { WorktreeScriptsSection } from "../WorktreeScriptsSection";
import { contextOf, costOf, fmt, Meter, percent, Ring, TextAction, usePlan } from "./parts";
import type { ThreadInfo } from "./useThreadInfo";
import { useThreadRates } from "./useThreadRates";

const FILE_ROWS = 4;

/**
 * A cell of the panel's stat grids: what it says, the number under it, what that number is, and its
 * unit. A box row holds what the thread spent; a plain row under it, in dimmer text and no box,
 * holds the rates that explain it.
 */
type Stat = [label: string, value: string, tip: string, unit?: string];

function StatGrid({ stats, quiet }: { stats: readonly Stat[]; quiet?: boolean }) {
  return (
    <dl className="grid grid-cols-3 gap-2">
      {stats.map(([label, value, tip, unit]) => (
        <Tooltip key={label} label={tip}>
          <div
            className={cx(
              "flex min-w-0 flex-col gap-0.5 px-3",
              quiet ? "py-1" : "rounded-lg bg-fill-subtle py-2",
            )}
          >
            <dd
              className={cx(
                "truncate tabular",
                quiet ? "text-caption text-fg-muted" : "font-medium text-body text-fg",
              )}
            >
              {value}
              {unit && (
                <span className={quiet ? "text-fg-faint" : "text-caption font-normal text-fg-muted"}>
                  {" "}
                  {unit}
                </span>
              )}
            </dd>
            <dt className={cx("truncate text-caption", quiet ? "text-fg-faint" : "text-fg-muted")}>
              {label}
            </dt>
          </div>
        </Tooltip>
      ))}
    </dl>
  );
}

function useFolded() {
  const [folded, setFolded] = useState<OverviewSection[]>(readFolded);
  useEffect(() => {
    const reread = () => setFolded(readFolded());
    window.addEventListener(FOLDED_EVENT, reread);
    return () => window.removeEventListener(FOLDED_EVENT, reread);
  }, []);
  const toggle = (section: OverviewSection) =>
    setFolded((current) => {
      const next = toggleFolded(current, section);
      writeFolded(next);
      return next;
    });
  return { isFolded: (section: OverviewSection) => isFoldedOf(folded, section), toggle };
}

/**
 * The Thread info card: a header naming the thread, the rows the header does not say, the to-dos
 * when the agent keeps a plan, this thread's usage around a context ring and the account's plan
 * limits, then the work: scripts, ports, lineage, changes, pull requests and every turn.
 */
export function ThreadInfoBody({ info }: { info: ThreadInfo }) {
  const { isFolded, toggle } = useFolded();
  const local = !info.host;
  return (
    <>
      <Header info={info} />
      <div className="mx-3 flex flex-col gap-0.5 rounded-lg bg-fill-subtle px-2 py-2">
        {info.account && (
          <Property label="Account">
            <span className="truncate">{info.account}</span>
          </Property>
        )}
        <Property
          label="Machine"
          wrap={(body) => (
            <MachineStatsPopover host={info.host} name={info.machineLabel} tip="Live stats" trigger={body} />
          )}
        >
          <Laptop size={14} className="shrink-0 text-fg-muted" />
          <span className="truncate">{info.machineLabel}</span>
        </Property>
        <Property
          label="Project"
          onClick={local ? () => openPath(info.cwd) : undefined}
          tip={local ? `Open in ${fileManagerName(appPlatform())}` : undefined}
        >
          <ProjectMark name={info.project} />
          <span className="truncate">{info.project}</span>
        </Property>
        {info.branch && (
          <Property label="Branch" tip={info.branch}>
            <GitBranch size={14} className="shrink-0 text-fg-muted" />
            <span className="truncate font-mono text-caption">{info.branch}</span>
          </Property>
        )}
      </div>
      {info.plan.length > 0 && <PlanSection info={info} folded={isFolded("todos")} onToggle={toggle} />}
      <ActivitySection info={info} folded={isFolded("activity")} onToggle={toggle} />
      <PlanLimitsSection threadId={info.id} folded={isFolded("limits")} onToggle={toggle} />
      <WorktreeScriptsSection cwd={local ? info.cwd : undefined} />
      <ThreadPortsSection cwd={local ? info.cwd : undefined} />
      {info.delegates > 0 && (
        <Section id="delegates" title="Lineage" count={info.delegates} folded={false} onToggle={toggle}>
          <DelegatePreview
            threadId={info.id}
            expanded={!isFolded("delegates")}
            onToggle={() => toggle("delegates")}
          />
        </Section>
      )}
      {info.changes && <ChangesSection info={info} folded={isFolded("changes")} onToggle={toggle} />}
      {info.pullsOn && (
        <PullsSection
          cwd={info.repo}
          host={info.host}
          branch={info.branch}
          folded={isFolded("pulls")}
          onToggle={toggle}
        />
      )}
      <TurnsSection
        key={info.id}
        turns={info.turns}
        threadId={info.id}
        running={info.running}
        model={info.model}
        harness={info.harnessId}
        rawModel={info.rawModel}
        folded={isFolded("log")}
        onToggle={toggle}
      />
    </>
  );
}

function Header({ info }: { info: ThreadInfo }) {
  return (
    <div className="flex items-start gap-3 px-4 pt-4">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-fill-subtle">
        {info.harnessId ? <HarnessIcon id={info.harnessId} size={18} /> : <ProjectMark name={info.project} />}
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="line-clamp-2 font-medium text-body text-fg">{info.title}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-caption text-fg-muted">
          <StatusIcon status={info.status} size={12} />
          <span className="truncate">
            {[
              info.statusLabel,
              info.model ?? info.harnessName,
              info.updatedAt ? relativeAge(info.updatedAt) : undefined,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
      </div>
    </div>
  );
}

type SectionProps = { info: ThreadInfo; folded: boolean; onToggle: (id: OverviewSection) => void };

function PlanSection({ info, folded, onToggle }: SectionProps) {
  const done = info.plan.filter((p) => p.status === "completed").length;
  return (
    <Section
      id="todos"
      title="To-dos"
      action={
        <span className="pr-1 text-caption text-fg-muted tabular">
          {done} of {info.plan.length}
        </span>
      }
      folded={folded}
      onToggle={onToggle}
    >
      <div className="px-2">
        <Meter fraction={done / info.plan.length} className="mt-1 mb-2" />
        <ul className="flex flex-col gap-1">
          {info.plan.map((entry) => (
            <li key={entry.content} className="flex items-start gap-2 text-callout">
              <span
                className={cx(
                  "mt-px flex size-4 shrink-0 items-center justify-center rounded-full border",
                  entry.status === "completed" && "border-accent bg-accent text-accent-fg",
                  entry.status === "in_progress" && "border-accent",
                  entry.status === "blocked" && "border-warning text-warning",
                  entry.status === "pending" && "border-border-strong",
                )}
              >
                {entry.status === "completed" && <Check size={10} />}
                {entry.status === "in_progress" && <span className="size-1.5 rounded-full bg-accent" />}
                {entry.status === "blocked" && <CircleAlert size={10} />}
              </span>
              <span className="min-w-0">
                <span className={cx("block", entry.status === "completed" ? "text-fg-muted" : "text-fg")}>
                  {entry.content}
                </span>
                {entry.status === "blocked" && entry.blockedReason && (
                  <span className="block text-caption text-fg-muted">{entry.blockedReason}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Section>
  );
}

function ChangesSection({ info, folded, onToggle }: SectionProps) {
  const openDiff = () => showPanel("changes");
  return (
    <Section
      id="changes"
      title="Changes"
      count={info.files.length || undefined}
      action={info.files.length ? <TextAction label="Review" onClick={openDiff} /> : undefined}
      folded={folded}
      onToggle={onToggle}
    >
      {info.files.length === 0 && (
        <p className="flex min-h-7 items-center px-2 text-callout text-fg-muted">None uncommitted.</p>
      )}
      {info.files.slice(0, FILE_ROWS).map((file) => {
        const parts = file.path.split("/");
        const name = parts.pop();
        return (
          <Tooltip key={file.path} label={file.path}>
            <button
              type="button"
              onClick={openDiff}
              className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 text-left text-callout hover:bg-fill-subtle"
            >
              <span className="w-3 shrink-0 font-mono text-caption text-fg-faint">
                {file.status.slice(0, 1).toUpperCase()}
              </span>
              <span className="min-w-0 truncate text-fg">{name}</span>
              <span className="min-w-0 flex-1 truncate text-caption text-fg-faint">{parts.join("/")}</span>
              <DiffCount added={file.added} removed={file.removed} />
            </button>
          </Tooltip>
        );
      })}
      {info.files.length > FILE_ROWS && (
        <button
          type="button"
          onClick={openDiff}
          className="flex min-h-7 w-full items-center gap-1 px-2 text-caption text-fg-muted hover:text-fg"
        >
          {info.files.length - FILE_ROWS} more <ChevronRight size={12} />
        </button>
      )}
    </Section>
  );
}

function ActivitySection({ info, folded, onToggle }: SectionProps) {
  const ctx = contextOf(info);
  const rates = useThreadRates(info);
  const autoAt = useApp((s) => autoCompactThresholdFor(s, info.id));
  const compactAt = [ctx?.compactAt, autoAt]
    .filter((v): v is number => v !== undefined && v > 0 && !!ctx && v < ctx.size)
    .sort((a, b) => a - b)[0];
  const cost = costOf(info);
  const over = rates && rates.turns > 1 ? `Over the thread's last ${rates.turns} turns` : "This thread";
  const speed = rateValue(rates?.perSecond);
  const totals: Stat[] = [
    [cost.label, cost.value, cost.tip],
    ["Worked", fmt.duration(info.totals.workedMs), "Time the agent spent on turns"],
    [
      "Tokens",
      info.totals.tokens === undefined ? "–" : fmt.tokens(info.totals.tokens),
      "Input and output tokens",
    ],
  ];
  const pace: Stat[] = [
    [
      "Speed",
      speed,
      speed === "–"
        ? "How fast the model wrote needs a turn this window watched: a turn replayed from history has no timing of its calls"
        : `${over}: output tokens the model wrote per second of model time. Tool calls and approvals are not in it.`,
      speed === "–" ? undefined : "tok/s",
    ],
    [
      "Read a turn",
      rates?.promptPerTurn === undefined ? "–" : fmt.tokens(Math.round(rates.promptPerTurn)),
      "Input tokens an average turn read, cached ones included",
    ],
    [
      "Cached",
      rates?.cacheShare === undefined ? "–" : percent(rates.cacheShare),
      "The share of that input the harness served from its prompt cache",
    ],
  ];
  const facts = [
    `${info.counts.messages} message${info.counts.messages === 1 ? "" : "s"}`,
    `${info.counts.tools} tool call${info.counts.tools === 1 ? "" : "s"}`,
    info.counts.startedAt ? `started ${relativeAge(info.counts.startedAt)}` : undefined,
  ].filter(Boolean);
  return (
    <Section id="activity" title="This thread" folded={folded} onToggle={onToggle}>
      <div className="flex flex-col gap-2 px-2">
        {ctx && (
          <div className="flex items-center gap-3 rounded-lg bg-fill-subtle p-3">
            <div className="relative shrink-0">
              <Ring fraction={ctx.fraction} diameter={48} stroke={5} />
              <span className="absolute inset-0 flex items-center justify-center font-medium text-caption text-fg tabular">
                {percent(ctx.fraction)}
              </span>
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-callout text-fg">Context</span>
                <Tooltip label={info.running ? "Available when this turn ends" : "Compact the conversation"}>
                  <Pill
                    size="sm"
                    aria-label="Compact the conversation"
                    disabled={info.running}
                    onClick={() => void submit("/compact")}
                  >
                    Compact
                  </Pill>
                </Tooltip>
              </div>
              <span className="truncate text-caption text-fg-muted tabular">
                {ctx.estimated && "≈"}
                {fmt.tokens(ctx.used)} of {fmt.tokens(ctx.size)}
              </span>
              {compactAt && (
                <span className="text-caption text-fg-faint tabular">
                  Compacts at {fmt.tokens(compactAt)}
                </span>
              )}
            </div>
          </div>
        )}
        <StatGrid stats={totals} />
        <StatGrid stats={pace} quiet />
        <p className="px-0.5 pb-1 text-caption text-fg-muted tabular">{facts.join(" · ")}</p>
      </div>
    </Section>
  );
}

function PlanLimitsSection({
  threadId,
  folded,
  onToggle,
}: {
  threadId: string;
  folded: boolean;
  onToggle: (id: OverviewSection) => void;
}) {
  const plan = usePlan(threadId);
  if (!plan?.windows.length) return null;
  return (
    <Section
      id="limits"
      title="Plan limits"
      action={<TextAction label="Settings" onClick={() => openSettings("usage")} />}
      folded={folded}
      onToggle={onToggle}
    >
      <div className="flex flex-col gap-3 px-2 pb-1">
        {plan.windows.map((w) => (
          <PlanWindow key={`${w.minutes}-${w.label ?? ""}`} window={w} title={w.label} compact />
        ))}
      </div>
    </Section>
  );
}
