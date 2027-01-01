import {
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { leftPercent, resetLabel, type UsageWindow, windowTitle } from "../../acp/rustcode";
import { openPath } from "../../lib/native";
import { basename } from "../../lib/paths";
import { paceLabel, planPace } from "../../lib/planPace";
import { appPlatform, fileManagerName } from "../../lib/platform";
import { observeSize } from "../../lib/resize";
import { useClock } from "../../lib/useNow";
import { autoCompactThresholdFor } from "../../state/autoCompactRun";
import { openBrowserPreview } from "../../state/browserPreview";
import { delegateOriginOf, originText } from "../../state/delegateOrigin";
import { branchWord } from "../../state/delegates";
import { dueText, useLoopThreads } from "../../state/loops";
import { useMachines } from "../../state/machines";
import { useListeningPorts } from "../../state/ports";
import { dockDetails, selectThread, showPanel, useApp } from "../../state/store";
import { PermissionMenu } from "../ComposerFooter";
import type { CardTriggerProps } from "../cardPopover";
import { threadMachine } from "../composerFooterLayout";
import { useDelegateTotal } from "../DelegateTree";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  CornerUpLeft,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Globe,
  Laptop,
  ListChecks,
  Repeat,
} from "../icons";
import { Maximize2 } from "../iconsExtra";
import { showJob } from "../JobRunBar";
import { DeviceGlyphIcon } from "../MachineGlyph";
import { MachineSelector } from "../MachineSelector";
import { MachineStatsPopover } from "../MachineStatsCard";
import { HEADER_HEIGHT } from "../MainHeader";
import { pullPill } from "../overview";
import { PlanStepIcon } from "../PlanStepIcon";
import { ProjectMark } from "../ProjectMark";
import { ProjectPicker } from "../ProjectPicker";
import { cx, Tooltip } from "../primitives";
import { DiffCount } from "../Rows";
import { useBranchPulls } from "../ThreadDetails";
import { contextOf, costOf, fmt, Meter, percent, Ring, usePlan } from "./parts";
import { useInfoNavigation } from "./ThreadInfoNavigation";
import { type ThreadInfo, useThreadInfo } from "./useThreadInfo";

const asTrigger = (body: ReactElement) => body as ReactElement<CardTriggerProps & Record<string, unknown>>;

/** Whether the thread has no recorded work yet and should show only the compact workspace card. */
export function isCompactNewThread(
  info: Pick<ThreadInfo, "turns" | "files" | "plan" | "delegates" | "usage">,
): boolean {
  return (
    info.turns.length === 0 &&
    info.files.length === 0 &&
    info.plan.length === 0 &&
    info.delegates === 0 &&
    !info.usage?.size
  );
}

/** One headline stat shown in the compact card's context and usage layer. */
export interface CompactStat {
  label: string;
  value: string;
}

/** Headline thread stats for the compact card: cost or API value, worked duration and total tokens when recorded. */
export function compactThreadStats(info: Pick<ThreadInfo, "totals" | "billing">): CompactStat[] {
  const cost = costOf(info as ThreadInfo);
  const stats: CompactStat[] = [];
  if (cost.value !== "–") stats.push({ label: cost.label, value: cost.value });
  if (info.totals.workedMs > 0) {
    stats.push({
      label: "Total time",
      value: fmt.duration(info.totals.workedMs),
    });
  }
  if (info.totals.tokens !== undefined && info.totals.tokens > 0) {
    stats.push({
      label: "Tokens",
      value: fmt.tokens(info.totals.tokens),
    });
  }
  return stats;
}

export function compactTodos(plan: ThreadInfo["plan"]) {
  const active = plan.findIndex((step) => step.status === "in_progress");
  const focus = active >= 0 ? active : plan.findIndex((step) => step.status !== "completed");
  const start = Math.max(0, Math.min(focus < 0 ? plan.length : focus - 1, plan.length - 3));
  return plan.slice(start, start + 3);
}

/** Shortens model-scoped weekly labels like "Weekly · Sonnet" to "Sonnet" for the narrow compact card. */
export function compactLimitLabel(label: string | undefined, fallback: string): string {
  if (!label) return fallback;
  return label.replace(/^Weekly\s*·\s*/i, "").trim() || fallback;
}

const METER_GRID_STYLE = { gridTemplateColumns: "auto minmax(2rem, 1fr) auto" } as const;

const ROW_BASE = "flex min-h-6 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-caption text-fg";

const VALUE_BUTTON =
  "-mr-1.5 flex min-h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 hover:bg-fill data-[state=open]:bg-fill";

function CompactAction({ tip, ...props }: ComponentProps<"button"> & { tip?: string }) {
  return (
    <Tooltip label={tip} side="left">
      <button type="button" {...props} />
    </Tooltip>
  );
}

export function CompactRow({
  label,
  children,
  onClick,
  tip,
  wrap,
}: {
  label: string;
  children?: ReactNode;
  onClick?: () => void;
  tip?: string;
  wrap?: (body: ReactElement) => ReactNode;
}) {
  const caption = <span className="mr-auto shrink-0 text-fg-muted">{label}</span>;
  if (!onClick && !wrap) {
    return (
      <Tooltip label={tip} side="left">
        <div className={ROW_BASE} tabIndex={tip ? 0 : undefined}>
          {caption}
          {children}
        </div>
      </Tooltip>
    );
  }
  const Hint = wrap ? ChevronDown : ChevronRight;
  const body = (
    <CompactAction tip={tip} onClick={onClick} className={VALUE_BUTTON}>
      <span className="sr-only">{label}</span>
      {children}
      <Hint size={wrap ? 11 : 12} className="shrink-0 text-fg-muted" />
    </CompactAction>
  );
  return (
    <div className={ROW_BASE}>
      {caption}
      {wrap ? wrap(body) : body}
    </div>
  );
}

export function branchTip(branch: string, value: Pick<HTMLElement, "scrollWidth" | "clientWidth">) {
  return value.scrollWidth > value.clientWidth ? branch : undefined;
}

function CompactBranchRow({ branch }: { branch: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [tip, setTip] = useState<string>();
  useLayoutEffect(() => {
    const value = ref.current;
    if (!value) return;
    const measure = () => setTip(branchTip(branch, value));
    measure();
    return observeSize(value, measure);
  }, [branch]);
  return (
    <CompactRow label="Branch" tip={tip}>
      <GitBranch size={12} className="shrink-0 text-fg-muted" />
      <span ref={ref} className="mr-4.5 truncate font-mono">
        {branch}
      </span>
    </CompactRow>
  );
}

export function CompactGitRows({
  branch,
  files,
  added,
  removed,
}: {
  branch?: string;
  files: number;
  added: number;
  removed: number;
}) {
  return (
    <>
      {branch && <CompactBranchRow branch={branch} />}
      {files > 0 && (
        <CompactRow label="Changes" onClick={() => showPanel("changes")}>
          <span className="truncate">
            {files} {files === 1 ? "file" : "files"}
          </span>
          <DiffCount added={added} removed={removed} />
        </CompactRow>
      )}
    </>
  );
}

function CompactProjectRow({ info }: { info: ThreadInfo }) {
  const thread = useApp((s) => s.threads[info.id]);
  const local = !info.host;
  const body = (
    <>
      <ProjectMark
        name={info.project}
        project={{ path: info.repo, host: info.host }}
        size={16}
        radius="rounded-inline"
      />
      <span className="truncate font-medium">{info.project}</span>
    </>
  );
  if (!thread) {
    return (
      <CompactRow
        label="Project"
        onClick={local ? () => openPath(info.cwd) : undefined}
        tip={local ? `Open in ${fileManagerName(appPlatform())}` : undefined}
      >
        {body}
      </CompactRow>
    );
  }
  return (
    <CompactRow
      label="Project"
      tip={thread.cwd || "Choose a folder"}
      wrap={(trigger) => (
        <ProjectPicker
          thread={thread}
          cwd={thread.cwd}
          host={info.host}
          repo={info.repo}
          trigger={asTrigger(trigger)}
          tooltip={false}
          side="bottom"
        />
      )}
    >
      {body}
    </CompactRow>
  );
}

function CompactMachineRow({ info }: { info: ThreadInfo }) {
  const thread = useApp((s) => s.threads[info.id]);
  const machines = useMachines((s) => s.machines);
  const paired = machines.length > 0;
  const there = threadMachine(info.host, machines);
  return (
    <CompactRow
      label="Machine"
      wrap={(body) =>
        paired && thread ? (
          <MachineSelector thread={thread} trigger={asTrigger(body)} side="bottom" noTooltip />
        ) : (
          <MachineStatsPopover host={info.host} name={info.machineLabel} trigger={body} />
        )
      }
    >
      {there ? (
        <DeviceGlyphIcon glyph={there.glyph} tint={there.tint} size={12} />
      ) : (
        <Laptop size={12} className="shrink-0 text-fg-muted" />
      )}
      <span className="truncate text-fg">{there?.name ?? info.machineLabel}</span>
    </CompactRow>
  );
}

const USAGE_ACTION = "Open full usage and limits";

function usageLabel(metrics: CompactStat[]) {
  return `${metrics.map(({ label, value }) => `${label}, ${value}`).join(". ")}. ${USAGE_ACTION}`;
}

export function CompactUsage({
  stats,
  ctx,
  autoAt,
  windows = [],
}: {
  stats: CompactStat[];
  ctx?: ReturnType<typeof contextOf>;
  autoAt?: number;
  windows?: UsageWindow[];
}) {
  const compactAt = [ctx?.compactAt, autoAt]
    .filter((v): v is number => v !== undefined && v > 0 && !!ctx && v < ctx.size)
    .sort((a, b) => a - b)[0];
  const pairedContext = stats.length === 1;
  const contextValue = ctx ? `${fmt.tokens(ctx.used)} / ${fmt.tokens(ctx.size)}` : "0%";
  const context = { label: "Context", value: contextValue };
  const contextTip = ctx
    ? `Context · ${percent(ctx.fraction)} used (${ctx.used.toLocaleString()} of ${ctx.size.toLocaleString()} tokens)${compactAt ? ` · compacts at ${fmt.tokens(compactAt)}` : ""}`
    : "Context · 0% used";
  const gauge = ctx && ctx.fraction > 0 ? <Ring fraction={ctx.fraction} diameter={16} stroke={3} /> : null;
  const limits = windows.map((w) => {
    const pace = planPace(w);
    const left = leftPercent(w);
    const title = compactLimitLabel(w.label, windowTitle(w));
    const detail = [resetLabel(w), pace && paceLabel(pace)].filter(Boolean).join(" · ");
    const runsOut = pace?.kind === "runsOut";
    const tone: "default" | "warn" | "danger" =
      left < 5 ? "danger" : left < 20 || runsOut ? "warn" : "default";
    return {
      title,
      left,
      tip: `${w.label || title} · ${detail || USAGE_ACTION}`,
      runsOut,
      tone,
      tick: pace ? pace.evenLeft / 100 : undefined,
      label: w.label,
    };
  });

  return (
    <div className="flex w-full flex-col gap-1 border-border border-t pt-1.5">
      {stats.length > 0 && (
        <CompactAction
          data-floating-thread-stats
          aria-label={usageLabel(pairedContext ? [...stats, context] : stats)}
          tip={pairedContext && ctx ? `${contextTip}\n${USAGE_ACTION}` : USAGE_ACTION}
          onClick={dockDetails}
          className="flex w-full rounded-md bg-fill-subtle py-1.5 text-center text-caption hover:bg-fill"
        >
          <span className="flex w-full divide-x divide-fg/15">
            {stats.map((stat) => (
              <span key={stat.label} className="flex min-w-0 flex-1 flex-col gap-0.5 px-0.5">
                <span className="truncate font-medium text-sub text-fg tabular">{stat.value}</span>
                <span className="truncate text-fg-muted">{stat.label}</span>
              </span>
            ))}
            {pairedContext && (
              <span className="flex min-w-0 flex-1 items-center justify-center gap-1">
                {gauge}
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate font-medium text-sub text-fg tabular">{contextValue}</span>
                  <span className="text-fg-muted">Context</span>
                </span>
              </span>
            )}
          </span>
        </CompactAction>
      )}
      {!pairedContext && (
        <div className={ROW_BASE}>
          <span className="mr-auto text-fg-muted">Context</span>
          <CompactAction
            data-floating-thread-stats={stats.length === 0 || undefined}
            aria-label={usageLabel([context])}
            tip={ctx ? contextTip : USAGE_ACTION}
            onClick={dockDetails}
            className={VALUE_BUTTON}
          >
            {gauge}
            <span className="font-medium tabular">{contextValue}</span>
          </CompactAction>
        </div>
      )}
      {limits.length > 0 && (
        <div style={METER_GRID_STYLE} className="grid w-full gap-x-2.5 border-border border-t pt-1">
          {limits.map(({ title, label, left, tip, tone, runsOut, tick }, i) => (
            <div
              key={label ?? title + i}
              className="col-span-full grid grid-cols-subgrid items-center px-1.5 text-caption"
            >
              <span className="max-w-14 truncate text-fg-muted">{title}</span>
              <CompactAction
                aria-label={usageLabel([{ label: title, value: `${left}% left` }])}
                tip={tip}
                onClick={dockDetails}
                className="-mx-1.5 col-span-2 grid min-h-5 grid-cols-subgrid items-center rounded-md px-1.5 text-left text-caption hover:bg-fill"
              >
                <Meter fraction={left / 100} remaining thin tick={tick} tone={tone} />
                <span
                  className={cx(
                    "text-right font-medium tabular",
                    tone === "danger"
                      ? "text-danger"
                      : runsOut || tone === "warn"
                        ? "text-warning"
                        : "text-fg",
                  )}
                >
                  {left}% left
                </span>
              </CompactAction>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function CompactDelegates({ threadId, onOpen }: { threadId: string; onOpen: () => void }) {
  const total = useDelegateTotal(threadId);
  const status = branchWord(total, true);
  return (
    <CompactAction
      tip={`${total.threads} total · ${branchWord(total)}`}
      onClick={onOpen}
      className={cx(ROW_BASE, "text-left hover:bg-fill")}
    >
      <Bot size={12} className="shrink-0 text-fg-muted" />
      <span className="shrink-0">Delegates</span>
      <span className="ml-auto shrink-0 text-fg-muted tabular">{total.threads}</span>
      {status !== "done" && (
        <span className={cx("truncate tabular text-fg-muted", total.counts.needs > 0 && "text-warning")}>
          · {status}
        </span>
      )}
      <ChevronRight size={12} className="shrink-0 text-fg-muted" />
    </CompactAction>
  );
}

function CompactAutomation({ threadId }: { threadId: string }) {
  const job = useLoopThreads((s) => s.loopOf[threadId]);
  const due = useLoopThreads((s) => (job ? s.dueByLoop[job] : undefined));
  const name = useLoopThreads((s) => s.byThread[threadId]);
  if (!job || due === undefined) return null;
  return (
    <CompactRow
      label="Automation"
      tip={`${name} · ${new Date(due).toLocaleString()}`}
      onClick={() => showJob(job)}
    >
      <Repeat size={12} className="shrink-0 text-fg-muted" />
      <NextRun due={due} />
    </CompactRow>
  );
}

function NextRun({ due }: { due: number }) {
  const now = useClock();
  return <span className="truncate tabular">{dueText(due, now)}</span>;
}

export function CompactWorkspaceRows({
  info,
}: {
  info: Pick<ThreadInfo, "id" | "worktreePath" | "host" | "cwd" | "verification">;
}) {
  const sessions = useApp((s) => s.sessions);
  const links = useApp((s) => s.links.links);
  const parent = useMemo(() => delegateOriginOf(sessions, info.id, links), [sessions, info.id, links]);
  const parentId = parent?.listed && parent.id;
  const ports = useListeningPorts(info.host ? undefined : info.cwd);
  const server = ports[0];
  const { worktreePath, verification } = info;
  return (
    <>
      {worktreePath && (
        <CompactRow
          label="Worktree"
          tip={worktreePath}
          onClick={info.host ? undefined : () => openPath(worktreePath)}
        >
          <FolderGit2 size={12} className="shrink-0 text-fg-muted" />
          <span className="truncate">{basename(worktreePath)}</span>
        </CompactRow>
      )}
      {parent && (
        <CompactRow
          label="Parent"
          tip={originText(parent)}
          onClick={parentId ? () => selectThread(parentId) : undefined}
        >
          <CornerUpLeft size={12} className="shrink-0 text-fg-muted" />
          <span className="truncate">{parent.title}</span>
        </CompactRow>
      )}
      {verification.label !== "No test observed" && (
        <CompactRow label="Verification" tip={verification.tip}>
          <span
            className={cx(
              "truncate",
              verification.label === "Test command failed"
                ? "text-danger"
                : verification.warning && "text-warning",
            )}
          >
            {verification.label.replace("Test command ", "Test ")}
          </span>
        </CompactRow>
      )}
      {server && (
        <CompactRow
          label={ports.length === 1 ? "Server" : "Servers"}
          tip={ports.map((p) => p.url).join("\n")}
          onClick={ports.length === 1 ? () => void openBrowserPreview(info.id, server.url) : dockDetails}
        >
          <Globe size={12} className="shrink-0 text-fg-muted" />
          <span className="truncate tabular">
            {ports.length === 1 ? `localhost:${server.port}` : `${ports.length} listening`}
          </span>
        </CompactRow>
      )}
      <CompactAutomation threadId={info.id} />
    </>
  );
}

function FloatingCardBody({ info }: { info: ThreadInfo }) {
  const hadTip = useRef(false);
  useLayoutEffect(() => {
    const beforeTipDismiss = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        hadTip.current = e.target instanceof Element && e.target.hasAttribute("aria-describedby");
      }
    };
    window.addEventListener("keydown", beforeTipDismiss, true);
    return () => window.removeEventListener("keydown", beforeTipDismiss, true);
  }, []);
  const [, setTarget] = useInfoNavigation();
  const pulls = useBranchPulls(info.host, info.repo, info.branch, info.pullsOn);
  const hasHeaderToggle = useApp((s) => s.headerButtons.includes("details"));
  const autoAt = useApp((s) => autoCompactThresholdFor(s, info.id));
  const plan = usePlan(info.id);
  const fresh = isCompactNewThread(info);
  const stats = fresh ? [] : compactThreadStats(info);
  const doneTodos = info.plan.filter((p) => p.status === "completed").length;
  const pull = info.pullsOn && !fresh ? pulls.rows[0] : undefined;
  const pill = pull && pullPill(pull);
  const hasWorkLinks = info.plan.length > 0 || info.delegates > 0 || pull;
  return (
    <div
      style={{ top: HEADER_HEIGHT + 8 }}
      className="rc-floating-info-anchor pointer-events-none absolute right-0 z-20 flex max-w-full"
    >
      <aside
        aria-label="Thread info"
        data-floating-thread-info
        tabIndex={-1}
        onKeyDown={(e) => {
          const target = e.target;
          if (e.key !== "Escape" || e.defaultPrevented || !(target instanceof HTMLElement)) return;
          if (target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')) return;
          e.preventDefault();
          e.stopPropagation();
          if (!hadTip.current) target.blur();
        }}
        className="rc-floating-info glass-filter pointer-events-auto relative mx-3 flex min-h-0 min-w-0 flex-col gap-1.5 overflow-y-auto rounded-menu p-2 outline-none"
      >
        <div className="flex flex-col gap-0.5">
          {!hasHeaderToggle && (
            <div className="mb-1 flex items-center justify-between border-border border-b px-1.5 pb-1 font-medium text-caption">
              Thread info
              <Tooltip label="Dock full panel" side="bottom">
                <button
                  type="button"
                  aria-label="Dock full panel"
                  data-floating-thread-info-expand
                  onClick={dockDetails}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg active:bg-fill-strong"
                >
                  <Maximize2 size={12} />
                </button>
              </Tooltip>
            </div>
          )}
          <CompactMachineRow info={info} />
          <CompactProjectRow info={info} />
          <div className={ROW_BASE}>
            <span className="mr-auto text-fg-muted">Access</span>
            <PermissionMenu
              threadId={info.id}
              dense
              className="-mr-1.5 min-w-0 shrink! gap-1.5! rounded-md! [&>span]:truncate [&:not(.text-warning)>span]:text-fg"
            />
          </div>
          <CompactGitRows
            branch={info.branch}
            files={info.files.length}
            added={info.added}
            removed={info.removed}
          />
          <CompactWorkspaceRows info={info} />
        </div>

        {hasWorkLinks && (
          <nav aria-label="Thread links" className="flex flex-col gap-0.5 border-border border-t pt-1.5">
            {info.plan.length > 0 && (
              <button
                type="button"
                onClick={dockDetails}
                className="flex w-full flex-col gap-0.5 rounded-md px-1.5 text-left text-caption text-fg hover:bg-fill"
              >
                <span className="flex min-h-6 w-full items-center gap-1.5">
                  <ListChecks size={12} className="shrink-0 text-fg-muted" />
                  <span className="min-w-0 flex-1 truncate">To-dos</span>
                  <span
                    className={cx(
                      "shrink-0 tabular",
                      doneTodos === info.plan.length ? "text-success" : "text-fg-muted",
                    )}
                  >
                    {doneTodos}/{info.plan.length}
                  </span>
                  <ChevronRight size={12} className="shrink-0 text-fg-muted" />
                </span>
                {compactTodos(info.plan).map((step, i) => (
                  <span
                    key={`${i}-${step.content}`}
                    className={cx(
                      "flex h-5 w-full items-center gap-1.5",
                      step.status !== "in_progress" && "text-fg-muted",
                    )}
                  >
                    <span className="flex w-3 shrink-0 scale-75 justify-center">
                      <PlanStepIcon status={step.status} live={info.running} />
                    </span>
                    <span className="sr-only">{step.status.replace("_", " ")} </span>
                    <span className="truncate">{step.content}</span>
                  </span>
                ))}
              </button>
            )}
            {info.delegates > 0 && (
              <CompactDelegates
                threadId={info.id}
                onOpen={() => {
                  dockDetails();
                  setTarget({ id: info.id, screen: "delegates" });
                }}
              />
            )}
            {pull && pill && (
              <Tooltip label={pull.title} side="left">
                <button
                  type="button"
                  onClick={() => showPanel("pulls")}
                  className="flex min-h-6 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-caption text-fg hover:bg-fill"
                >
                  <GitPullRequest size={12} className="shrink-0 text-fg-muted" />
                  <span className="shrink-0 font-medium">#{pull.number}</span>
                  <span
                    className={cx(
                      "ml-auto truncate",
                      pill.tone === "warning" ? "text-warning" : "text-fg-muted",
                    )}
                  >
                    {pill.label}
                  </span>
                  <ChevronRight size={12} className="shrink-0 text-fg-muted" />
                </button>
              </Tooltip>
            )}
          </nav>
        )}

        <CompactUsage stats={stats} ctx={contextOf(info)} autoAt={autoAt} windows={plan?.windows} />
      </aside>
    </div>
  );
}

/** Detached compact glass card floating in the chat's right margin when Thread info is not docked. */
export function FloatingThreadInfo() {
  const info = useThreadInfo();
  if (!info) return null;
  return <FloatingCardBody key={info.id} info={info} />;
}
