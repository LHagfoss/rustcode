import { type ReactElement, type ReactNode, useSyncExternalStore } from "react";
import { leftPercent, resetLabel, windowTitle } from "../../acp/rustcode";
import { openPath } from "../../lib/native";
import { paceLabel, planPace } from "../../lib/planPace";
import { appPlatform, fileManagerName } from "../../lib/platform";
import { autoCompactThresholdFor } from "../../state/autoCompactRun";
import { formatBytePair, machineWarningSeverity, useMachineStats } from "../../state/machineStats";
import { useMachines } from "../../state/machines";
import { dockDetails, showPanel, useApp } from "../../state/store";
import { PermissionMenu } from "../ComposerFooter";
import type { CardTriggerProps } from "../cardPopover";
import { threadMachine } from "../composerFooterLayout";
import { Bot, ChevronRight, FileDiff, GitBranch, GitPullRequest, Laptop, ListChecks } from "../icons";
import { Maximize2 } from "../iconsExtra";
import { DeviceGlyphIcon } from "../MachineGlyph";
import { MachineSelector } from "../MachineSelector";
import { MachineStatsPopover } from "../MachineStatsCard";
import { HEADER_HEIGHT } from "../MainHeader";
import { pullPill } from "../overview";
import { ProjectMark } from "../ProjectMark";
import { ProjectPicker } from "../ProjectPicker";
import { cx, Tooltip } from "../primitives";
import { DiffCount } from "../Rows";
import { useBranchPulls } from "../ThreadDetails";
import { contextOf, costOf, fmt, Meter, percent, usePlan } from "./parts";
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

/** One boxed headline stat shown in the compact card's context and usage layer. */
export interface CompactStat {
  label: string;
  value: string;
  tip: string;
}

/** Headline thread stats for the compact card: cost or API value, worked duration and total tokens when recorded. */
export function compactThreadStats(info: Pick<ThreadInfo, "totals" | "billing">): CompactStat[] {
  const cost = costOf(info as ThreadInfo);
  const stats: CompactStat[] = [];
  if (cost.value !== "–") stats.push({ label: cost.label, value: cost.value, tip: cost.tip });
  if (info.totals.workedMs > 0) {
    stats.push({
      label: "Worked",
      value: fmt.duration(info.totals.workedMs),
      tip: "Time the agent spent on turns",
    });
  }
  if (info.totals.tokens !== undefined && info.totals.tokens > 0) {
    stats.push({
      label: "Tokens",
      value: fmt.tokens(info.totals.tokens),
      tip: "Input and output tokens",
    });
  }
  return stats;
}

/** Label for the compact To-dos row: the active or next step's title, else "To-dos". */
export function activeTodoLabel(plan: ThreadInfo["plan"]): string {
  const active = plan.find((p) => p.status === "in_progress") ?? plan.find((p) => p.status === "pending");
  return active?.content.trim() || "To-dos";
}

/** Shortens model-scoped weekly labels like "Weekly · Sonnet" to "Sonnet" for the narrow compact card. */
export function compactLimitLabel(label: string | undefined, fallback: string): string {
  if (!label) return fallback;
  return label.replace(/^Weekly\s*·\s*/i, "").trim() || fallback;
}

function inField(target: EventTarget | null): boolean {
  const el = target instanceof HTMLElement ? target : null;
  return !!el?.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]');
}

function subscribeVisibility(onChange: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const METER_GRID_STYLE = { gridTemplateColumns: "auto minmax(2rem, 1fr) auto" } as const;

const ROW_BASE = "flex min-h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-caption text-fg";

function CompactRow({
  label,
  showLabel = false,
  children,
  onClick,
  tip,
  wrap,
  trailing,
}: {
  label: string;
  showLabel?: boolean;
  children: ReactNode;
  onClick?: () => void;
  tip?: string;
  wrap?: (body: ReactElement) => ReactNode;
  trailing?: ReactNode;
}) {
  const caption = <span className="sr-only">{label} </span>;
  const body =
    onClick || wrap ? (
      <button type="button" onClick={onClick} className={cx(ROW_BASE, "hover:bg-fill")}>
        {caption}
        {children}
      </button>
    ) : (
      <div className={ROW_BASE}>
        {caption}
        {children}
      </div>
    );
  return (
    <div className="flex min-w-0 items-center gap-1">
      {showLabel && (
        <span aria-hidden className="mr-auto shrink-0 px-1.5 text-caption text-fg-muted">
          {label}
        </span>
      )}
      {wrap ? wrap(body) : tip ? <Tooltip label={tip}>{body}</Tooltip> : body}
      {trailing}
    </div>
  );
}

function CompactProjectRow({ info }: { info: ThreadInfo }) {
  const thread = useApp((s) => s.threads[info.id]);
  const local = !info.host;
  const dock = (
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
  );
  const body = (
    <>
      <ProjectMark name={info.project} size={16} radius="rounded-inline" />
      <span className="truncate font-medium">{info.project}</span>
    </>
  );
  if (!thread) {
    return (
      <CompactRow
        label="Project"
        showLabel
        onClick={local ? () => openPath(info.cwd) : undefined}
        tip={local ? `Open in ${fileManagerName(appPlatform())}` : undefined}
        trailing={dock}
      >
        {body}
      </CompactRow>
    );
  }
  return (
    <CompactRow
      label="Project"
      showLabel
      trailing={dock}
      wrap={(trigger) => (
        <ProjectPicker
          thread={thread}
          cwd={thread.cwd}
          host={info.host}
          trigger={asTrigger(trigger)}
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
      showLabel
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
      {info.isWorktree && <span className="ml-auto shrink-0 text-fg-muted">Worktree</span>}
    </CompactRow>
  );
}

function severityTone(severity: "warn" | "high" | null): "muted" | "warn" | "danger" {
  if (severity === "high") return "danger";
  if (severity === "warn") return "warn";
  return "muted";
}

function severityText(severity: "warn" | "high" | null): string {
  if (severity === "high") return "text-danger";
  if (severity === "warn") return "text-warning";
  return "text-fg";
}

function MachineLoadSection({ host, name }: { host: string; name: string }) {
  const visible = useSyncExternalStore(subscribeVisibility, isDocumentVisible, () => true);
  const { stats } = useMachineStats(host, visible);
  if (!stats) return null;
  const { latest } = stats;
  const cpuSeverity = machineWarningSeverity(latest.warnings, "cpu");
  const memSeverity = machineWarningSeverity(latest.warnings, "memory");
  const diskSeverity = machineWarningSeverity(latest.warnings, "disk");
  const memFraction = latest.memoryTotalBytes > 0 ? latest.memoryUsedBytes / latest.memoryTotalBytes : 0;
  const diskFraction = latest.diskTotalBytes > 0 ? latest.diskUsedBytes / latest.diskTotalBytes : 0;
  const trigger = (
    <button
      type="button"
      data-floating-machine-load
      aria-label="Machine load"
      style={METER_GRID_STYLE}
      className="grid w-full items-center gap-x-2.5 gap-y-1.5 rounded-lg px-1.5 py-1 text-left text-caption hover:bg-fill"
    >
      <span className="text-fg-muted">CPU</span>
      <Meter fraction={latest.cpuPercent / 100} thin tone={severityTone(cpuSeverity)} />
      <span className={cx("text-right font-medium tabular", severityText(cpuSeverity))}>
        {Math.round(latest.cpuPercent)}%
      </span>
      <span className="text-fg-muted">Memory</span>
      <Meter fraction={memFraction} thin tone={severityTone(memSeverity)} />
      <span className={cx("text-right font-medium tabular", severityText(memSeverity))}>
        {formatBytePair(latest.memoryUsedBytes, latest.memoryTotalBytes)}
      </span>
      {latest.diskTotalBytes > 0 && (
        <>
          <span className="text-fg-muted">Disk</span>
          <Meter fraction={diskFraction} thin tone={severityTone(diskSeverity)} />
          <span className={cx("text-right font-medium tabular", severityText(diskSeverity))}>
            {formatBytePair(latest.diskUsedBytes, latest.diskTotalBytes)}
          </span>
        </>
      )}
    </button>
  );
  return (
    <div className="border-border border-t pt-1.5">
      <MachineStatsPopover host={host} name={name} trigger={trigger} />
    </div>
  );
}

function FloatingCardBody({ info }: { info: ThreadInfo }) {
  const pulls = useBranchPulls(info.host, info.repo, info.branch, info.pullsOn);
  const ctx = contextOf(info);
  const autoAt = useApp((s) => autoCompactThresholdFor(s, info.id));
  const compactAt = [ctx?.compactAt, autoAt]
    .filter((v): v is number => v !== undefined && v > 0 && !!ctx && v < ctx.size)
    .sort((a, b) => a - b)[0];
  const compactTick = ctx && compactAt ? compactAt / ctx.size : undefined;
  const plan = usePlan(info.id);
  const fresh = isCompactNewThread(info);
  const stats = fresh ? [] : compactThreadStats(info);
  const doneTodos = info.plan.filter((p) => p.status === "completed").length;
  const pull = info.pullsOn && !fresh ? pulls.rows[0] : undefined;
  const pill = pull && pullPill(pull);
  const hasWorkLinks = info.plan.length > 0 || info.delegates > 0 || pull;
  const limits = (plan?.windows ?? []).map((w) => {
    const pace = planPace(w);
    const left = leftPercent(w);
    const title = compactLimitLabel(w.label, windowTitle(w));
    const runsOut = pace?.kind === "runsOut";
    const tone: "default" | "warn" | "danger" =
      left < 5 ? "danger" : left < 20 || runsOut ? "warn" : "default";
    return {
      title,
      left,
      reset: resetLabel(w),
      pace,
      runsOut,
      tone,
      tick: pace ? pace.evenLeft / 100 : undefined,
      label: w.label,
    };
  });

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
          if (e.key !== "Escape" || e.defaultPrevented || inField(e.target)) return;
          e.preventDefault();
          e.stopPropagation();
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        }}
        className="rc-floating-info glass-filter pointer-events-auto relative mx-3 flex min-h-0 min-w-0 flex-col gap-1.5 overflow-y-auto rounded-menu p-2 outline-none"
      >
        <div className="flex flex-col gap-0.5">
          <CompactProjectRow info={info} />
          <CompactMachineRow info={info} />
          {(info.branch || info.files.length > 0) && (
            <div className="flex min-w-0 items-center justify-between gap-1">
              {info.branch ? (
                <CompactRow label="Branch" tip={info.branch}>
                  <GitBranch size={12} className="shrink-0 text-fg-muted" />
                  <span className="truncate font-mono text-fg">{info.branch}</span>
                </CompactRow>
              ) : (
                <CompactRow label="Changes" onClick={() => showPanel("changes")}>
                  <FileDiff size={12} className="shrink-0 text-fg-muted" />
                  <span className="truncate text-fg">Changes</span>
                </CompactRow>
              )}
              {info.files.length > 0 && (
                <Tooltip label={`Changes · ${info.files.length} file${info.files.length === 1 ? "" : "s"}`}>
                  <button
                    type="button"
                    aria-label="Changes"
                    onClick={() => showPanel("changes")}
                    className="flex min-h-6 shrink-0 items-center gap-1 rounded-full px-1.5 text-caption hover:bg-fill"
                  >
                    <DiffCount added={info.added} removed={info.removed} />
                  </button>
                </Tooltip>
              )}
            </div>
          )}
          <div className="flex min-h-6 items-center justify-between px-1.5">
            <span className="text-caption text-fg-muted">Access</span>
            <PermissionMenu threadId={info.id} dense className="-mr-1.5" />
          </div>
        </div>

        {hasWorkLinks && (
          <nav aria-label="Thread links" className="flex flex-col gap-0.5 border-border border-t pt-1.5">
            {info.plan.length > 0 && (
              <button
                type="button"
                onClick={dockDetails}
                className="flex min-h-6 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-caption text-fg hover:bg-fill"
              >
                <ListChecks size={12} className="shrink-0 text-fg-muted" />
                <span className="min-w-0 flex-1 truncate">{activeTodoLabel(info.plan)}</span>
                <span
                  className={cx(
                    "shrink-0 tabular",
                    doneTodos === info.plan.length ? "text-success" : "text-fg-muted",
                  )}
                >
                  {doneTodos}/{info.plan.length}
                </span>
                <ChevronRight size={12} className="shrink-0 text-fg-muted" />
              </button>
            )}
            {info.delegates > 0 && (
              <button
                type="button"
                onClick={dockDetails}
                className="flex min-h-6 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-caption text-fg hover:bg-fill"
              >
                <Bot size={12} className="shrink-0 text-fg-muted" />
                <span className="shrink-0">Delegates</span>
                <span className="flex flex-1 justify-end text-fg-muted tabular">{info.delegates}</span>
                <ChevronRight size={12} className="shrink-0 text-fg-muted" />
              </button>
            )}
            {pull && pill && (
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
            )}
          </nav>
        )}

        {stats.length > 0 && (
          <div className="flex justify-center border-border border-t px-1.5 pt-2 pb-1">
            <Tooltip
              label={
                <span className="flex flex-col gap-1">
                  {stats.map((stat) => (
                    <span key={stat.label}>
                      {stat.label} · {stat.tip}
                    </span>
                  ))}
                  <span className="text-fg-muted">Open full usage and limits</span>
                </span>
              }
              side="left"
            >
              <button
                type="button"
                onClick={dockDetails}
                data-floating-thread-stats
                style={{ maxWidth: stats.length * 96 }}
                className="w-full rounded-lg text-left hover:bg-fill"
              >
                <dl className="flex gap-1.5">
                  {stats.map((stat) => (
                    <div
                      key={stat.label}
                      className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-lg border border-border bg-fill-subtle p-1.5"
                    >
                      <dd className="truncate font-medium text-sub text-fg tabular">{stat.value}</dd>
                      <dt className="truncate text-caption text-fg-muted">{stat.label}</dt>
                    </div>
                  ))}
                </dl>
              </button>
            </Tooltip>
          </div>
        )}

        <div className="border-border border-t pt-1.5">
          <Tooltip
            label={
              <span className="flex flex-col gap-1">
                <span>
                  {ctx
                    ? `Context · ${percent(ctx.fraction)} used (${ctx.used.toLocaleString()} of ${ctx.size.toLocaleString()} tokens)${compactAt ? ` · compacts at ${fmt.tokens(compactAt)}` : ""}`
                    : "Context · 0% used"}
                </span>
                <span className="text-fg-muted">Open full usage and limits</span>
              </span>
            }
            side="left"
          >
            <button
              type="button"
              onClick={dockDetails}
              className="block w-full rounded-lg px-1.5 py-1 text-left hover:bg-fill"
            >
              <div
                style={METER_GRID_STYLE}
                className="grid w-full items-center gap-x-2.5 gap-y-1.5 text-caption"
              >
                <span className="max-w-14 truncate text-fg-muted">Context</span>
                <Meter fraction={ctx?.fraction ?? 0} thin tick={compactTick} />
                <span className="text-right font-medium text-fg tabular">
                  {ctx ? `${fmt.tokens(ctx.used)} / ${fmt.tokens(ctx.size)}` : "0%"}
                </span>
              </div>
            </button>
          </Tooltip>
        </div>

        {limits.length > 0 && (
          <div className="border-border border-t pt-1.5">
            <Tooltip
              label={
                <span className="flex flex-col gap-1">
                  {limits.map(({ title, label, left, reset, pace }, i) => (
                    <span key={label ?? title + i}>
                      {label || title} · {left}% left{reset && ` · ${reset}`}
                      {pace ? ` · ${paceLabel(pace)}` : ""}
                    </span>
                  ))}
                  <span className="text-fg-muted">Open full usage and limits</span>
                </span>
              }
              side="left"
            >
              <button
                type="button"
                onClick={dockDetails}
                style={METER_GRID_STYLE}
                className="grid w-full items-center gap-x-2.5 gap-y-1.5 rounded-lg px-1.5 py-1 text-left text-caption hover:bg-fill"
              >
                {limits.map(({ title, label, left, tone, runsOut, tick }, i) => (
                  <div key={label ?? title + i} className="contents">
                    <span className="max-w-14 truncate text-fg-muted">{title}</span>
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
                  </div>
                ))}
              </button>
            </Tooltip>
          </div>
        )}

        <MachineLoadSection host={info.host} name={info.machineLabel} />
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
