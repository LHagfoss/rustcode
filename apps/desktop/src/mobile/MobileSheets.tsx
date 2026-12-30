import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { leftPercent, shownWindow } from "../acp/rustcode";
import { signOutOfHub } from "../acp/transport";
import { displayPath, type SessionSummary } from "../acp/types";
import { assessApproval } from "../lib/approval";
import { currentInstallOffer, promptInstall, subscribeInstallOffer } from "../lib/installApp";
import { writeWebSurfacePreference } from "../lib/pwa";
import type { InboxItem } from "../state/inbox";
import { reconnectMachine, useMachines } from "../state/machines";
import {
  setArchived,
  setNewThreadHost,
  setProjectCwd,
  setSmartUi,
  setTextSize,
  setTheme,
  setThreadStatus,
  startNewThread,
  statusOf,
  togglePin,
  useApp,
} from "../state/store";
import type { ThreadState } from "../state/thread";
import { RiskBadge } from "../ui/AttentionCards";
import { ChangesPanel } from "../ui/ChangesPanel";
import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  FolderOpen,
  Monitor,
  Pin,
  PinOff,
  RefreshCw,
  Smartphone,
} from "../ui/icons";
import { Archive, LogOut } from "../ui/iconsExtra";
import { ProjectMark } from "../ui/ProjectMark";
import { cx, Pill, Switch } from "../ui/primitives";
import { inboxActions } from "./inboxActions";
import { MobileSheet } from "./MobileSheet";
import {
  ALL_MACHINES,
  type MobileMachineOption,
  mobilePlanUsageLabel,
  projectOptionsForHost,
} from "./mobileState";

/** Bottom sheet to choose a target machine and project folder before starting a new thread. */
export function MobileNewThreadSheet({
  open,
  initialProject,
  machines,
  onClose,
  onStart,
}: {
  open: boolean;
  initialProject?: string;
  machines: MobileMachineOption[];
  onClose: () => void;
  onStart: () => void;
}) {
  const sessions = useApp((s) => s.sessions);
  const defaultCwd = useApp((s) => s.projectCwd || s.defaultCwd);
  const newHost = useApp((s) => s.newThreadHost);
  const [host, setHost] = useState(newHost);
  const [customPath, setCustomPath] = useState("");

  const hostOptions = useMemo(() => machines.filter((m) => m.id !== ALL_MACHINES), [machines]);

  useEffect(() => {
    if (!open) return;
    setHost(newHost);
    setCustomPath(initialProject ?? "");
  }, [open, newHost, initialProject]);

  const projects = useMemo(
    () => projectOptionsForHost({ sessions, host, defaultCwd }),
    [sessions, host, defaultCwd],
  );

  const launch = (folder: string) => {
    setNewThreadHost(host);
    if (folder.trim()) setProjectCwd(folder.trim());
    startNewThread();
    onClose();
    onStart();
  };

  return (
    <MobileSheet open={open} title="New thread" subtitle="Pick a project folder" onClose={onClose}>
      <div className="flex flex-col gap-4 px-4 py-3">
        {hostOptions.length > 1 && (
          <div className="flex flex-col gap-2">
            <span className="font-medium text-sub text-fg-muted">Run on</span>
            <div className="flex flex-wrap gap-2">
              {hostOptions.map((machine) => (
                <Pill
                  key={machine.id}
                  prominent={machine.id === host}
                  size="lg"
                  disabled={!machine.online}
                  onClick={() => setHost(machine.id)}
                  className="h-9 px-3"
                >
                  <span
                    aria-hidden
                    className={cx("size-2 rounded-full", machine.online ? "bg-success" : "bg-fg-faint")}
                  />
                  <span>{machine.label}</span>
                </Pill>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <span className="font-medium text-sub text-fg-muted">Folder path</span>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={customPath}
              onChange={(event) => setCustomPath(event.target.value)}
              placeholder={defaultCwd ? displayPath(defaultCwd) : "/path/to/project"}
              aria-label="Folder path"
              className="h-11 min-w-0 flex-1 rounded-xl bg-surface-2 px-3 text-body text-fg outline-none placeholder:text-fg-faint"
            />
            <Pill
              prominent
              size="lg"
              onClick={() => launch(customPath.trim() || defaultCwd)}
              className="h-11 px-4"
            >
              Start
            </Pill>
          </div>
        </div>

        {projects.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="mb-1 font-medium text-sub text-fg-muted">Recent projects</span>
            {projects.map((project) => (
              <button
                key={project.path}
                type="button"
                onClick={() => launch(project.path)}
                className="rc-m-tap rc-m-row flex min-h-12 w-full items-center gap-3 rounded-xl px-3 py-2 text-left"
              >
                <ProjectMark name={project.name} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium text-body text-fg">{project.name}</span>
                  <span className="truncate font-mono text-caption text-fg-faint">
                    {displayPath(project.path)}
                  </span>
                </span>
                <FolderOpen size={14} className="shrink-0 text-fg-faint" />
              </button>
            ))}
          </div>
        )}
      </div>
    </MobileSheet>
  );
}

/** Bottom sheet hosting desktop's ChangesPanel for viewing git diffs and staging files on mobile. */
export function MobileChangesSheet({
  open,
  onClose,
  onReview,
}: {
  open: boolean;
  onClose: () => void;
  onReview: (threadId: string) => void;
}) {
  return (
    <MobileSheet open={open} title="Changes" tall onClose={onClose}>
      <div className="flex h-full min-h-0 flex-col bg-bg">
        <ChangesPanel onReview={onReview} />
      </div>
    </MobileSheet>
  );
}

/** Bottom sheet showing the active thread's step-by-step plan progress. */
export function MobilePlanSheet({
  open,
  thread,
  onClose,
}: {
  open: boolean;
  thread?: ThreadState;
  onClose: () => void;
}) {
  const steps = thread?.plan ?? [];
  const done = steps.filter((step) => step.status === "completed").length;

  return (
    <MobileSheet open={open} title="Plan" subtitle={`${done} of ${steps.length} done`} onClose={onClose}>
      <ol className="flex flex-col gap-1 px-4 py-3">
        {steps.map((entry, idx) => (
          <li key={idx} className="flex items-start gap-3 rounded-xl px-2 py-2">
            {entry.status === "completed" ? (
              <CircleCheck size={16} className="mt-0.5 shrink-0 text-success" />
            ) : entry.status === "in_progress" ? (
              <CircleDot size={16} className="mt-0.5 shrink-0 text-accent" />
            ) : entry.status === "blocked" ? (
              <CircleAlert size={16} className="mt-0.5 shrink-0 text-warning" />
            ) : (
              <CircleDashed size={16} className="mt-0.5 shrink-0 text-fg-faint" />
            )}
            <div className="min-w-0 flex-1">
              <p className={cx("text-body", entry.status === "completed" && "text-fg-muted")}>
                {entry.content}
              </p>
              {entry.status === "blocked" && entry.blockedReason && (
                <p className="mt-0.5 text-caption text-fg-muted">{entry.blockedReason}</p>
              )}
            </div>
          </li>
        ))}
      </ol>
    </MobileSheet>
  );
}

/** Bottom sheet showing all threads awaiting approval, question answers, or failure retries. */
export function MobileInboxSheet({
  open,
  items,
  onClose,
  onOpenThread,
}: {
  open: boolean;
  items: readonly InboxItem[];
  onClose: () => void;
  onOpenThread: (threadId: string) => void;
}) {
  return (
    <MobileSheet open={open} title="Needs you" subtitle={`${items.length} pending`} tall onClose={onClose}>
      <div className="flex flex-col gap-3 px-4 py-3">
        {items.length === 0 ? (
          <p className="py-10 text-center text-callout text-fg-muted">Nothing waiting on you.</p>
        ) : (
          items.map((item) => (
            <MobileInboxCard
              key={item.key}
              item={item}
              onOpen={() => {
                onClose();
                onOpenThread(item.threadId);
              }}
            />
          ))
        )}
      </div>
    </MobileSheet>
  );
}

export function MobileInboxCard({ item, onOpen }: { item: InboxItem; onOpen: () => void }) {
  const risk =
    item.kind === "approval" && item.request ? assessApproval(item.request, item.project) : undefined;
  const destructive = risk?.level === "destructive";
  const actions = inboxActions(item).filter(
    (action) => action.label !== "Open" && !(destructive && action.primary),
  );
  return (
    <div className="flex flex-col gap-3 rounded-xl bg-surface-2 p-4">
      <button type="button" onClick={onOpen} className="rc-m-tap flex flex-col gap-1 text-left">
        <span className="flex flex-wrap items-center gap-2 font-medium text-body text-fg">
          {item.title}
          {risk && risk.level !== "safe" && <RiskBadge risk={risk} />}
        </span>
        <span className="wrap-anywhere text-callout text-fg-muted">{item.detail}</span>
      </button>
      <div
        className={cx(
          "flex flex-wrap items-center gap-y-2",
          risk && actions.length === 4 ? "gap-x-1" : "gap-x-2",
        )}
      >
        {destructive && (
          <Pill prominent onClick={onOpen}>
            Open
          </Pill>
        )}
        {actions.map((action) => (
          <Pill
            key={action.label}
            prominent={action.primary}
            quiet={action.label === "Dismiss"}
            onClick={action.run}
          >
            {action.label}
          </Pill>
        ))}
        {!destructive && (
          <Pill quiet onClick={onOpen}>
            Open
          </Pill>
        )}
      </div>
    </div>
  );
}

/** Bottom sheet to filter threads by machine across the paired fleet. */
export function MobileMachineSheet({
  open,
  selected,
  machines,
  onSelect,
  onClose,
}: {
  open: boolean;
  selected: string;
  machines: MobileMachineOption[];
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const pairedMachines = useMachines((s) => s.machines);

  return (
    <MobileSheet open={open} title="Machines" subtitle="Filter threads by host" onClose={onClose}>
      <div className="flex flex-col gap-1 px-4 py-3">
        {machines.map((machine) => {
          const picked = machine.id === selected;
          const peer = pairedMachines.find((m) => m.id === machine.id);
          return (
            <div
              key={machine.id}
              className={cx(
                "flex min-h-14 items-center gap-2 rounded-xl px-3 py-2",
                picked && "bg-surface-2",
              )}
            >
              <button
                type="button"
                onClick={() => {
                  onSelect(machine.id);
                  onClose();
                }}
                className="rc-m-tap flex min-w-0 flex-1 items-center gap-3 text-left"
              >
                <span
                  aria-hidden
                  className={cx(
                    "size-2 shrink-0 rounded-full",
                    machine.online ? "bg-success" : "bg-fg-faint",
                  )}
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium text-body text-fg">{machine.label}</span>
                  <span className="text-caption text-fg-muted">
                    {machine.threadCount} {machine.threadCount === 1 ? "thread" : "threads"}
                    {!machine.online && " · Offline"}
                  </span>
                </span>
                {picked && <Check size={16} className="shrink-0 text-accent" />}
              </button>
              {peer && !machine.online && (
                <Pill size="sm" onClick={() => reconnectMachine(peer)}>
                  <RefreshCw size={12} />
                  <span>Retry</span>
                </Pill>
              )}
            </div>
          );
        })}
      </div>
    </MobileSheet>
  );
}

/** Bottom action sheet for Pin, Settle/Reopen, and Archive operations on a thread. */
export function MobileThreadActionsSheet({
  session,
  onClose,
  onArchived,
}: {
  session: SessionSummary | null;
  onClose: () => void;
  onArchived?: () => void;
}) {
  const archived = useApp((s) => !!session && !!s.archived[session.id]);
  const pinned = useApp((s) => (session ? s.pinned.includes(session.id) : false));
  const status = useApp((s) => (session ? statusOf(s, session.id) : "idle"));

  if (!session) return null;

  const isSettled = status === "done";

  return (
    <MobileSheet
      open
      title={session.title?.trim() || "Untitled thread"}
      subtitle={displayPath(session.worktree?.repo || session.cwd)}
      onClose={onClose}
    >
      <div className="flex flex-col gap-1 px-4 py-3">
        <button
          type="button"
          onClick={() => {
            togglePin(session.id);
            onClose();
          }}
          className="rc-m-tap rc-m-row flex min-h-12 w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-body text-fg"
        >
          {pinned ? (
            <PinOff size={16} className="text-fg-muted" />
          ) : (
            <Pin size={16} className="text-fg-muted" />
          )}
          <span>{pinned ? "Unpin thread" : "Pin thread"}</span>
        </button>
        <button
          type="button"
          onClick={() => {
            void setThreadStatus(session.id, isSettled ? "idle" : "done");
            onClose();
          }}
          className="rc-m-tap rc-m-row flex min-h-12 w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-body text-fg"
        >
          <CircleCheck size={16} className="text-fg-muted" />
          <span>{isSettled ? "Reopen thread" : "Mark settled"}</span>
        </button>
        <button
          type="button"
          onClick={() => {
            if (!setArchived(session.id, !archived)) return;
            onClose();
            if (!archived) onArchived?.();
          }}
          className={`rc-m-tap rc-m-row flex min-h-12 w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-body ${archived ? "text-fg" : "text-danger"}`}
        >
          <Archive size={16} />
          <span>{archived ? "Restore thread" : "Archive on this device"}</span>
        </button>
      </div>
    </MobileSheet>
  );
}

/** Mobile settings, usage overview, desktop view switch, and hub sign-out sheet. */
export function MobileSettingsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const theme = useApp((s) => s.theme);
  const textSize = useApp((s) => s.textSize);
  const smartUi = useApp((s) => s.smartUi);
  const transport = useApp((s) => s.transport);
  const enginePhase = useApp((s) => s.engine.phase);
  const connectedHosts = useApp((s) => s.connectedHosts);
  const harnesses = useApp((s) => s.harnesses?.harnesses);
  const planCache = useApp((s) => s.planCache);
  const offer = useSyncExternalStore(subscribeInstallOffer, currentInstallOffer, () => "none" as const);

  const usageEntries = useMemo(() => {
    const rows: { key: string; label: string; left: number; reset?: string }[] = [];
    for (const [key, plan] of Object.entries(planCache)) {
      if (!plan) continue;
      const win = shownWindow(plan);
      if (!win) continue;
      rows.push({
        key,
        label: mobilePlanUsageLabel(key, plan, harnesses),
        left: leftPercent(win),
        reset: win.resetsAt
          ? new Date(win.resetsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
          : undefined,
      });
    }
    return rows;
  }, [harnesses, planCache]);

  return (
    <MobileSheet open={open} title="Settings" tall onClose={onClose}>
      <div className="flex flex-col gap-6 px-4 py-4">
        <section className="flex flex-col gap-2">
          <h3 className="font-medium text-sub text-fg-muted">Connection</h3>
          <div className="flex flex-col gap-1 rounded-xl bg-surface-2 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-body text-fg">
                {transport === "hub"
                  ? "RustCode Hub"
                  : transport === "mock"
                    ? "Preview mode"
                    : "Local bridge"}
              </span>
              <span className="flex items-center gap-1.5 text-caption text-fg-muted">
                <span
                  aria-hidden
                  className={cx("size-2 rounded-full", enginePhase === "ready" ? "bg-success" : "bg-warning")}
                />
                {enginePhase === "ready" ? "Connected" : "Connecting"}
              </span>
            </div>
            <p className="text-caption text-fg-muted">
              RustCode engine
              {connectedHosts.length > 0 &&
                ` · ${connectedHosts.length} paired ${connectedHosts.length === 1 ? "machine" : "machines"}`}
            </p>
          </div>
        </section>

        <section className="flex flex-col gap-3">
          <h3 className="font-medium text-sub text-fg-muted">Appearance</h3>
          <div className="flex flex-col gap-3 rounded-xl bg-surface-2 p-4">
            <div className="flex flex-col gap-2">
              <span className="text-callout text-fg">Theme</span>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    ["system", "System"],
                    ["light", "Light"],
                    ["dark", "Dark"],
                  ] as const
                ).map(([value, label]) => (
                  <Pill key={value} prominent={theme === value} size="md" onClick={() => setTheme(value)}>
                    {label}
                  </Pill>
                ))}
              </div>
            </div>
            <div className="rule-t flex flex-col gap-2 pt-3">
              <span className="text-callout text-fg">Text size</span>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    ["small", "Default"],
                    ["medium", "Large"],
                    ["large", "Larger"],
                  ] as const
                ).map(([value, label]) => (
                  <Pill
                    key={value}
                    prominent={textSize === value}
                    size="md"
                    onClick={() => setTextSize(value)}
                  >
                    {label}
                  </Pill>
                ))}
              </div>
            </div>
            <div className="rule-t flex items-center justify-between gap-3 pt-3">
              <div className="min-w-0 flex-1">
                <p className="text-callout text-fg">Interactive views</p>
                <p className="text-caption text-fg-muted">Render charts, cards, and tables in chat.</p>
              </div>
              <Switch label="Interactive views" checked={smartUi} onChange={setSmartUi} />
            </div>
          </div>
        </section>

        {usageEntries.length > 0 && (
          <section className="flex flex-col gap-2">
            <h3 className="font-medium text-sub text-fg-muted">Plan usage</h3>
            <div className="flex flex-col gap-3 rounded-xl bg-surface-2 p-4">
              {usageEntries.map((entry) => (
                <div key={entry.key} className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-callout">
                    <span className="truncate font-medium text-fg">{entry.label}</span>
                    <span className="shrink-0 text-fg-muted tabular">{entry.left}% left</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-fill">
                    <div className="h-full rounded-full bg-accent" style={{ width: `${entry.left}%` }} />
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {offer !== "none" && (
          <section className="flex flex-col gap-2">
            <h3 className="font-medium text-sub text-fg-muted">App</h3>
            <div className="flex flex-col gap-2 rounded-xl bg-surface-2 p-4">
              <div className="flex items-center gap-2">
                <Smartphone size={16} className="shrink-0 text-fg-muted" />
                <span className="min-w-0 flex-1 text-callout text-fg">
                  {offer === "installed" ? "Installed as an app" : "Install RustCode"}
                </span>
              </div>
              {offer === "prompt" && (
                <Pill size="lg" onClick={() => void promptInstall()} className="h-11 w-full justify-center">
                  Add to Home Screen
                </Pill>
              )}
              {offer === "ios-hint" && (
                <p className="text-caption text-fg-muted">
                  Tap Share, then “Add to Home Screen”, to open RustCode without the browser.
                </p>
              )}
            </div>
          </section>
        )}

        <section className="flex flex-col gap-2">
          <h3 className="font-medium text-sub text-fg-muted">Workspace</h3>
          <div className="flex flex-col gap-2">
            <Pill
              size="lg"
              onClick={() => {
                onClose();
                writeWebSurfacePreference("desktop");
              }}
              className="h-11 w-full justify-center"
            >
              <Monitor size={16} />
              <span>Switch to Desktop view</span>
            </Pill>
            {transport === "hub" && (
              <Pill
                danger
                size="lg"
                onClick={() => {
                  onClose();
                  signOutOfHub();
                }}
                className="h-11 w-full justify-center"
              >
                <LogOut size={16} />
                <span>Sign out of Hub</span>
              </Pill>
            )}
          </div>
        </section>
      </div>
    </MobileSheet>
  );
}
