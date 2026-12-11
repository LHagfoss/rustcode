import type { ReactElement, ReactNode } from "react";
import { leftPercent, windowTitle } from "../../acp/rustcode";
import { openPath } from "../../lib/native";
import { appPlatform, fileManagerName } from "../../lib/platform";
import { useMachines } from "../../state/machines";
import { dockDetails, setPanel, showPanel, useApp } from "../../state/store";
import { PermissionMenu } from "../ComposerFooter";
import type { CardTriggerProps } from "../cardPopover";
import { threadMachine } from "../composerFooterLayout";
import { Bot, ChevronRight, FileDiff, GitBranch, GitPullRequest, Laptop, ListChecks, X } from "../icons";
import { History, Maximize2 } from "../iconsExtra";
import { DeviceGlyphIcon } from "../MachineGlyph";
import { MachineSelector } from "../MachineSelector";
import { MachineStatsPopover } from "../MachineStatsCard";
import { HEADER_HEIGHT } from "../MainHeader";
import { pullPill } from "../overview";
import { ProjectMark } from "../ProjectMark";
import { ProjectPicker } from "../ProjectPicker";
import { cx, Tooltip } from "../primitives";
import { DiffCount } from "../Rows";
import { StatusIcon } from "../Status";
import { useBranchPulls } from "../ThreadDetails";
import { contextOf, Meter, percent, usePlan } from "./parts";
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

function inField(target: EventTarget | null): boolean {
  const el = target instanceof HTMLElement ? target : null;
  return !!el?.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]');
}

function CompactRow({
  label,
  children,
  onClick,
  tip,
  wrap,
}: {
  label: string;
  children: ReactNode;
  onClick?: () => void;
  tip?: string;
  wrap?: (body: ReactElement) => ReactNode;
}) {
  const inner =
    "flex min-h-7 min-w-0 flex-1 items-center justify-end gap-1.5 rounded-md px-1.5 text-right text-callout text-fg";
  const body =
    onClick || wrap ? (
      <button type="button" onClick={onClick} className={cx(inner, "hover:bg-fill")}>
        {children}
      </button>
    ) : (
      <div className={inner}>{children}</div>
    );
  return (
    <div className="flex min-h-7 items-center gap-2 px-1">
      <span className="shrink-0 pl-1 text-caption text-fg-muted">{label}</span>
      {wrap ? wrap(body) : tip ? <Tooltip label={tip}>{body}</Tooltip> : body}
    </div>
  );
}

function CompactProjectRow({ info }: { info: ThreadInfo }) {
  const thread = useApp((s) => s.threads[info.id]);
  const local = !info.host;
  const body = (
    <>
      <ProjectMark name={info.project} />
      <span className="truncate">{info.project}</span>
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
      wrap={(body) =>
        paired && thread ? (
          <MachineSelector thread={thread} trigger={asTrigger(body)} side="bottom" noTooltip />
        ) : (
          <MachineStatsPopover host={info.host} name={info.machineLabel} trigger={body} />
        )
      }
    >
      {there ? (
        <DeviceGlyphIcon glyph={there.glyph} tint={there.tint} size={13} />
      ) : (
        <Laptop size={13} className="shrink-0 text-fg-muted" />
      )}
      <span className="truncate">{there?.name ?? info.machineLabel}</span>
    </CompactRow>
  );
}

function FloatingCardBody({ info }: { info: ThreadInfo }) {
  const pulls = useBranchPulls(info.host, info.repo, info.branch, info.pullsOn);
  const ctx = contextOf(info);
  const plan = usePlan(info.id);
  const fresh = isCompactNewThread(info);
  const doneTodos = info.plan.filter((p) => p.status === "completed").length;
  const hasWorkLinks =
    !fresh &&
    (info.plan.length > 0 ||
      info.delegates > 0 ||
      info.files.length > 0 ||
      (info.pullsOn && pulls.rows.length > 0) ||
      info.turns.length > 0);
  const primaryWindow = plan?.windows[0];
  const primaryLeft = primaryWindow ? leftPercent(primaryWindow) : undefined;
  const hasMeters = !fresh && (!!ctx || primaryLeft !== undefined);
  const subtitle = [info.statusLabel, info.model ?? info.harnessName].filter(Boolean).join(" · ");

  return (
    <aside
      aria-label="Thread info"
      data-floating-thread-info
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented || inField(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        setPanel(null);
      }}
      style={{ top: HEADER_HEIGHT + 8 }}
      className="elevated rc-tab-in absolute right-3 z-10 flex max-h-[calc(100%-64px)] w-[244px] flex-col gap-1.5 overflow-y-auto rounded-menu p-2 outline-none transition-transform duration-150 ease-out [.rc-chat-column:has([aria-label='Find_in_thread'])_&]:translate-y-11"
    >
      <div className="flex items-center justify-between gap-2 px-1.5 pt-0.5">
        <span className="flex min-w-0 items-center gap-1.5 text-caption text-fg-muted">
          <StatusIcon status={info.status} size={12} />
          <span className="truncate">{subtitle || "Thread info"}</span>
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip label="Dock full panel" side="bottom">
            <button
              type="button"
              aria-label="Dock full panel"
              data-floating-thread-info-expand
              onClick={dockDetails}
              className="inline-flex size-6 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg active:bg-fill-strong"
            >
              <Maximize2 size={13} />
            </button>
          </Tooltip>
          <Tooltip label="Hide thread info" side="bottom">
            <button
              type="button"
              aria-label="Hide thread info"
              data-floating-thread-info-close
              onClick={() => setPanel(null)}
              className="inline-flex size-6 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg active:bg-fill-strong"
            >
              <X size={13} />
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="flex flex-col">
        <CompactProjectRow info={info} />
        <CompactMachineRow info={info} />
        {info.branch && (
          <CompactRow label="Branch" tip={info.branch}>
            <GitBranch size={13} className="shrink-0 text-fg-muted" />
            <span className="truncate font-mono text-caption">{info.branch}</span>
          </CompactRow>
        )}
        <CompactRow label="Access">
          <PermissionMenu threadId={info.id} className="-mr-1" />
        </CompactRow>
      </div>

      {hasWorkLinks && (
        <nav aria-label="Thread links" className="flex flex-col border-border border-t pt-1.5">
          {info.plan.length > 0 && (
            <button
              type="button"
              onClick={dockDetails}
              className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 text-left text-callout text-fg hover:bg-fill"
            >
              <ListChecks size={13} className="shrink-0 text-fg-muted" />
              <span className="shrink-0">To-dos</span>
              <span className="flex flex-1 justify-end text-caption text-fg-muted tabular">
                {doneTodos}/{info.plan.length}
              </span>
              <ChevronRight size={13} className="shrink-0 text-fg-muted" />
            </button>
          )}
          {info.delegates > 0 && (
            <button
              type="button"
              onClick={dockDetails}
              className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 text-left text-callout text-fg hover:bg-fill"
            >
              <Bot size={13} className="shrink-0 text-fg-muted" />
              <span className="shrink-0">Delegates</span>
              <span className="flex flex-1 justify-end text-caption text-fg-muted tabular">
                {info.delegates}
              </span>
              <ChevronRight size={13} className="shrink-0 text-fg-muted" />
            </button>
          )}
          {info.files.length > 0 && (
            <button
              type="button"
              onClick={() => showPanel("changes")}
              className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 text-left text-callout text-fg hover:bg-fill"
            >
              <FileDiff size={13} className="shrink-0 text-fg-muted" />
              <span className="shrink-0">Changes</span>
              <span className="flex min-w-0 flex-1 justify-end">
                <DiffCount added={info.added} removed={info.removed} />
              </span>
              <ChevronRight size={13} className="shrink-0 text-fg-muted" />
            </button>
          )}
          {info.pullsOn && pulls.rows.length > 0 && (
            <button
              type="button"
              onClick={() => showPanel("pulls")}
              className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 text-left text-callout text-fg hover:bg-fill"
            >
              <GitPullRequest size={13} className="shrink-0 text-fg-muted" />
              <span className="shrink-0">Pull requests</span>
              <span className="flex min-w-0 flex-1 justify-end truncate text-caption text-fg-muted">
                {pulls.rows[0] ? pullPill(pulls.rows[0]).label : pulls.rows.length}
              </span>
              <ChevronRight size={13} className="shrink-0 text-fg-muted" />
            </button>
          )}
          {info.turns.length > 0 && (
            <button
              type="button"
              onClick={dockDetails}
              className="flex min-h-7 w-full items-center gap-2 rounded-md px-2 text-left text-callout text-fg hover:bg-fill"
            >
              <History size={13} className="shrink-0 text-fg-muted" />
              <span className="shrink-0">Turns</span>
              <span className="flex flex-1 justify-end text-caption text-fg-muted tabular">
                {info.turns.length}
              </span>
              <ChevronRight size={13} className="shrink-0 text-fg-muted" />
            </button>
          )}
        </nav>
      )}

      {hasMeters && (
        <div className="border-border border-t pt-1.5">
          <Tooltip label="Open full usage and limits" side="left">
            <button
              type="button"
              onClick={dockDetails}
              className="flex w-full flex-col gap-1.5 rounded-lg px-2 py-1.5 text-left hover:bg-fill"
            >
              {ctx && (
                <div className="flex items-center gap-2">
                  <span className="w-12 shrink-0 text-caption text-fg-muted">Context</span>
                  <Meter fraction={ctx.fraction} className="flex-1" />
                  <span className="w-8 shrink-0 text-right text-caption text-fg-muted tabular">
                    {percent(ctx.fraction)}
                  </span>
                </div>
              )}
              {primaryWindow && primaryLeft !== undefined && (
                <div className="flex items-center gap-2">
                  <span className="w-12 shrink-0 truncate text-caption text-fg-muted">
                    {primaryWindow.label ?? windowTitle(primaryWindow)}
                  </span>
                  <Meter fraction={Math.max(0, Math.min(1, 1 - primaryLeft / 100))} className="flex-1" />
                  <span className="w-8 shrink-0 text-right text-caption text-fg-muted tabular">
                    {Math.round(primaryLeft)}%
                  </span>
                </div>
              )}
            </button>
          </Tooltip>
        </div>
      )}
    </aside>
  );
}

/** Detached compact glass card floating in the chat's right margin when Thread info is not docked. */
export function FloatingThreadInfo() {
  const info = useThreadInfo();
  if (!info) return null;
  return <FloatingCardBody key={info.id} info={info} />;
}
