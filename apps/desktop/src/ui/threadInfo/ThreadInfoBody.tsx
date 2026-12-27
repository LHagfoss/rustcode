import { useCallback, useEffect, useState } from "react";
import { autoCompactThresholdFor } from "../../state/autoCompactRun";
import { openSettings, showPanel, submit, useApp } from "../../state/store";
import { relativeAge } from "../../state/threadFormat";
import { PermissionMenu } from "../ComposerFooter";
import { DelegatePreview } from "../DelegateTree";
import { HarnessIcon } from "../HarnessIcon";
import {
  Bot,
  ChevronRight,
  FileDiff,
  GitBranch,
  GitMerge,
  GitPullRequest,
  ListChecks,
  UserRound,
} from "../icons";
import { History } from "../iconsExtra";
import {
  FOLDED_EVENT,
  isFolded as isFoldedOf,
  type OverviewSection,
  pullPill,
  readFolded,
  toggleFolded,
  writeFolded,
} from "../overview";
import { ProjectMark } from "../ProjectMark";
import { cx, Pill, Tooltip } from "../primitives";
import { DiffCount } from "../Rows";
import { StatusIcon } from "../Status";
import { Property, PullsSection, Section, TurnsSection, useBranchPulls } from "../ThreadDetails";
import { ThreadPortsSection } from "../ThreadPorts";
import { PlanWindow } from "../ThreadUsage";
import { rateValue } from "../threadRates";
import { WorktreeScriptsSection } from "../WorktreeScriptsSection";
import { ContextBreakdown, contextCategories } from "./ContextBreakdown";
import { MachineProperty, ProjectProperty } from "./PlaceRows";
import { contextOf, costOf, fmt, percent, Ring, TextAction, usePlan } from "./parts";
import { type SubScreen, type SubScreenRow, shownScreen, subScreenRows } from "./subScreens";
import { useInfoNavigation } from "./ThreadInfoNavigation";
import { TodosSection } from "./TodosSection";
import type { ThreadInfo } from "./useThreadInfo";
import { useThreadRates } from "./useThreadRates";
import { WorktreeReview } from "./WorktreeReview";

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
                quiet ? "font-medium text-caption text-fg" : "font-medium text-body text-fg",
              )}
            >
              {value}
              {unit && <span className="text-caption font-normal text-fg-muted"> {unit}</span>}
            </dd>
            <dt className="truncate text-caption text-fg-muted">{label}</dt>
          </div>
        </Tooltip>
      ))}
    </dl>
  );
}

function useFolded(onReveal: () => void) {
  const [folded, setFolded] = useState<OverviewSection[]>(readFolded);
  useEffect(() => {
    const reread = () => {
      setFolded(readFolded());
      onReveal();
    };
    window.addEventListener(FOLDED_EVENT, reread);
    return () => window.removeEventListener(FOLDED_EVENT, reread);
  }, [onReveal]);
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
 * when the agent keeps a plan, a row into each of its lists (delegates, changes, pull requests,
 * turns), this thread's usage around a context ring and the account's plan limits. A list opens
 * as a screen of its own in the panel, its title the way back.
 */
export function ThreadInfoBody({ info }: { info: ThreadInfo }) {
  const [target, setTarget] = useInfoNavigation();
  const showOverview = useCallback(() => setTarget(null), [setTarget]);
  const { isFolded, toggle } = useFolded(showOverview);
  const [short, setShort] = useState(false);
  const measure = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setShort(entry.contentRect.height < 940);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const [open, setOpen] = useState<OverviewSection | null | undefined>();
  const active =
    open === undefined
      ? info.plan.length && !isFolded("todos")
        ? "todos"
        : isFolded("activity")
          ? null
          : "activity"
      : open;
  const collapsed = (id: OverviewSection) => (short ? active !== id : isFolded(id));
  const change = (id: OverviewSection) => (short ? setOpen(active === id ? null : id) : toggle(id));
  const pulls = useBranchPulls(info.host, info.repo, info.branch, info.pullsOn);
  const rows = subScreenRows({
    delegates: info.delegates,
    changes: !!info.changes,
    files: info.files.length,
    pullsOn: info.pullsOn,
    pulls: pulls.rows.length,
    turns: info.turns.length,
  });
  const screen = shownScreen(rows, target?.screen ?? null);
  if (screen) return <SubScreenView info={info} screen={screen} onBack={showOverview} />;
  const local = !info.host;
  return (
    <div ref={measure} className={cx("flex h-full flex-col", short ? "gap-1" : "gap-2")}>
      <div style={{ maxHeight: "48%" }} className="flex shrink-0 flex-col gap-2 overflow-y-auto">
        <Header info={info} />
        <div className="mx-3 flex shrink-0 flex-col rounded-lg bg-fill-subtle p-1">
          {info.account && (
            <Property label="Account">
              <UserRound size={14} className="shrink-0 text-fg-muted" />
              <span className="truncate">{info.account}</span>
            </Property>
          )}
          <MachineProperty info={info} />
          <ProjectProperty info={info} />
          <Property label="Verification" tip={info.verification.tip}>
            <ListChecks size={14} className="shrink-0 text-fg-muted" />
            <span
              className={cx(
                "truncate",
                info.verification.label === "Test command failed"
                  ? "text-danger"
                  : info.verification.warning && "text-warning",
              )}
            >
              {info.verification.label}
            </span>
          </Property>
          <Property label="Access">
            <PermissionMenu
              threadId={info.id}
              className="-mx-2 flex-1 gap-2! [&:not(.text-warning)>span]:text-fg"
            />
          </Property>
          {info.workflow && (
            <Property label="After merge">
              <GitMerge size={14} className="shrink-0 text-fg-muted" />
              <span className="truncate">
                {info.workflow === "full-stop" ? "Keep worktree" : "Clean up when safe"}
              </span>
            </Property>
          )}
          {info.branch && (
            <Property label="Branch" tip={info.branch}>
              <GitBranch size={14} className="shrink-0 text-fg-muted" />
              <span className="truncate font-mono text-callout">{info.branch}</span>
            </Property>
          )}
        </div>
        {info.isWorktree && (
          <WorktreeReview key={`worktree:${info.id}`} host={info.host} repo={info.repo} cwd={info.cwd} />
        )}
      </div>
      {info.plan.length > 0 && <TodosSection info={info} folded={collapsed("todos")} onToggle={change} />}
      <div className="flex min-h-0 flex-col gap-1 overflow-y-auto pb-2 [&>*]:shrink-0">
        <SubScreenLinks
          rows={rows}
          info={info}
          pull={pulls.rows[0]}
          onOpen={(screen) => setTarget({ id: info.id, screen })}
        />
        <ActivitySection key={info.id} info={info} folded={collapsed("activity")} onToggle={change} />
        <PlanLimitsSection threadId={info.id} folded={collapsed("limits")} onToggle={change} />
        <WorktreeScriptsSection cwd={local ? info.cwd : undefined} />
        <ThreadPortsSection cwd={local ? info.cwd : undefined} />
      </div>
    </div>
  );
}

const LINK_ICON = { delegates: Bot, changes: FileDiff, pulls: GitPullRequest, log: History } as const;

/** The overview's way into each list: one row each, with what the list holds at a glance. */
function SubScreenLinks({
  rows,
  info,
  pull,
  onOpen,
}: {
  rows: readonly SubScreenRow[];
  info: ThreadInfo;
  pull: ReturnType<typeof useBranchPulls>["rows"][number] | undefined;
  onOpen: (screen: SubScreen) => void;
}) {
  const glance = (row: SubScreenRow) => {
    if (row.id === "changes" && info.files.length)
      return <DiffCount added={info.added} removed={info.removed} />;
    if (row.id === "pulls" && pull) return <span className="truncate">{pullPill(pull).label}</span>;
    return null;
  };
  return (
    <nav aria-label="Thread lists" className="mx-3 flex shrink-0 flex-col rounded-lg bg-fill-subtle p-1">
      {rows.map((row) => {
        const Icon = LINK_ICON[row.id];
        return (
          <button
            key={row.id}
            type="button"
            onClick={() => onOpen(row.id)}
            className="flex min-h-8 w-full items-center gap-2 rounded-full px-2 text-left text-callout text-fg hover:bg-fill"
          >
            <Icon size={14} className="shrink-0 text-fg-muted" />
            <span className="shrink-0">{row.label}</span>
            {row.count !== undefined && (
              <span className="shrink-0 text-caption text-fg-muted tabular">{row.count}</span>
            )}
            <span className="flex min-w-0 flex-1 justify-end text-caption text-fg-muted">{glance(row)}</span>
            <ChevronRight size={14} className="shrink-0 text-fg-faint" />
          </button>
        );
      })}
    </nav>
  );
}

/** One list on a screen of its own: every row, not the overview's first few. */
function SubScreenView({
  info,
  screen,
  onBack,
}: {
  info: ThreadInfo;
  screen: SubScreen;
  onBack: () => void;
}) {
  const noToggle = () => undefined;
  if (screen === "delegates")
    return (
      <Section
        id="delegates"
        title="Delegates"
        count={info.delegates}
        folded={false}
        onToggle={noToggle}
        onBack={onBack}
      >
        <DelegatePreview threadId={info.id} />
      </Section>
    );
  if (screen === "changes")
    return <ChangesSection info={info} folded={false} onToggle={noToggle} onBack={onBack} />;
  if (screen === "pulls")
    return (
      <PullsSection
        cwd={info.repo}
        host={info.host}
        branch={info.branch}
        folded={false}
        onToggle={noToggle}
        onBack={onBack}
      />
    );
  return (
    <TurnsSection
      turns={info.turns}
      threadId={info.id}
      running={info.running}
      model={info.model}
      harness={info.harnessId}
      rawModel={info.rawModel}
      folded={false}
      onToggle={noToggle}
      onBack={onBack}
    />
  );
}

function Header({ info }: { info: ThreadInfo }) {
  return (
    <div className="flex items-start gap-3 px-4 pt-3">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-fill-subtle">
        {info.harnessId ? (
          <HarnessIcon id={info.harnessId} size={18} />
        ) : (
          <ProjectMark name={info.project} project={{ path: info.repo, host: info.host }} />
        )}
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

export type SectionProps = {
  info: ThreadInfo;
  folded: boolean;
  onToggle: (id: OverviewSection) => void;
  onBack?: () => void;
};

function ChangesSection({ info, folded, onToggle, onBack }: SectionProps) {
  const openDiff = () => showPanel("changes");
  return (
    <Section
      id="changes"
      title="Changes"
      count={info.files.length || undefined}
      action={info.files.length ? <TextAction label="Open diff" onClick={openDiff} /> : undefined}
      folded={folded}
      onToggle={onToggle}
      onBack={onBack}
    >
      {info.files.length === 0 && (
        <p className="flex min-h-7 items-center px-2 text-callout text-fg-muted">None uncommitted.</p>
      )}
      {info.files.map((file) => {
        const parts = file.path.split("/");
        const name = parts.pop();
        return (
          <Tooltip key={file.path} label={file.path}>
            <button
              type="button"
              onClick={openDiff}
              className="flex min-h-7 w-full items-center gap-2 rounded-full px-2 text-left text-callout hover:bg-fill-subtle"
            >
              <span className="w-3 shrink-0 font-mono text-caption text-fg-muted">
                {file.status.slice(0, 1).toUpperCase()}
              </span>
              <span className="min-w-0 truncate text-fg">{name}</span>
              <span className="min-w-0 flex-1 truncate text-caption text-fg-muted">{parts.join("/")}</span>
              <DiffCount added={file.added} removed={file.removed} />
            </button>
          </Tooltip>
        );
      })}
    </Section>
  );
}

function ActivitySection({ info, folded, onToggle }: SectionProps) {
  const ctx = contextOf(info);
  const [expanded, setExpanded] = useState(false);
  const categories = contextCategories(info.usage?.context);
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
    [
      "Total time",
      fmt.duration(info.totals.workedMs),
      "Time in turns plus waits before automatic continuations",
    ],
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
        ? "How fast the model wrote needs a turn with its output tokens and the time its model calls took; the harness reported neither yet"
        : `${over}: output tokens the model wrote per second of model time. Tool calls and approvals are not in it.`,
      speed === "–" ? undefined : "tok/s",
    ],
    [
      "Per turn",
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
      <div className="flex flex-col gap-2 px-1">
        {ctx && (
          <div className="flex items-center gap-3 rounded-lg bg-fill-subtle px-3 py-2">
            <div className="relative shrink-0">
              <Ring fraction={ctx.fraction} diameter={40} stroke={4} />
              <span className="absolute inset-0 flex items-center justify-center font-medium text-caption text-fg tabular">
                {percent(ctx.fraction)}
              </span>
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex items-center justify-between gap-2">
                {categories.length ? (
                  <button
                    type="button"
                    className="flex items-center gap-1 rounded-full font-medium text-callout text-fg hover:text-accent"
                    aria-expanded={expanded}
                    onClick={() => setExpanded(!expanded)}
                  >
                    Context
                    <ChevronRight size={12} className={cx("text-fg-muted", expanded && "rotate-90")} />
                  </button>
                ) : (
                  <span className="font-medium text-callout text-fg">Context</span>
                )}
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
                <span className="text-caption text-fg-muted tabular">
                  Compacts at {fmt.tokens(compactAt)}
                </span>
              )}
            </div>
          </div>
        )}
        {ctx && expanded && categories.length > 0 && <ContextBreakdown categories={categories} />}
        <StatGrid stats={totals} />
        {pace.some(([, value]) => value !== "–") && <StatGrid stats={pace} quiet />}
        <p className="px-3 pb-1 text-caption text-fg-muted tabular">{facts.join(" · ")}</p>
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
      <div className="mx-1 flex flex-col gap-3 rounded-lg bg-fill-subtle p-3">
        {plan.windows.map((w) => (
          <PlanWindow key={`${w.minutes}-${w.label ?? ""}`} window={w} title={w.label} compact />
        ))}
      </div>
    </Section>
  );
}
