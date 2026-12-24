/**
 * Unified two-pane loop workspace dialog: borderless live-editable prompt on the left (⌘S/Ctrl+S),
 * instant-apply inspector on the right (active toggle, countdown, schedule presets, priority,
 * recent runs, Run now / Stop / Fix).
 */

import { Dialog, DropdownMenu } from "radix-ui";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { projectName } from "../acp/types";
import { runThreadKey } from "../state/fleetLoops";
import {
  cancelLoopRun,
  LOOP_PRIORITIES,
  type Loop,
  type LoopPriority,
  loopState,
  loopToDraft,
  nextRunText,
  pauseReason,
  runLoopNow,
  saveLoopResult,
  scheduleInWords,
  setLoopPaused,
} from "../state/loops";
import { selfName, useLocalIdentity, useMachines } from "../state/machines";
import { openSettings } from "../state/store";
import { selectThread } from "../state/threadOpen";
import { CopyButton } from "./CopyButton";
import {
  ArrowUpRight,
  Check,
  Copy,
  Ellipsis,
  Folder,
  Pencil,
  Server,
  Shield,
  ShieldAlert,
  Trash2,
  X,
} from "./icons";
import { Play, SquareStop, Terminal, Webhook } from "./iconsExtra";
import { enableJobHarness } from "./JobCard";
import { FULL_RUN_FORMAT, RunList, RunTimelineStrip } from "./JobRuns";
import {
  Callout,
  cx,
  Kbd,
  MenuContent,
  menuItem,
  menuItemDanger,
  menuSeparator,
  Pill,
  Segments,
  Spinner,
  Switch,
} from "./primitives";
import { Select } from "./Select";

const SCHEDULE_PRESETS = [
  { value: "*/30 * * * *", label: "Every 30 minutes" },
  { value: "0 * * * *", label: "Every hour" },
  { value: "0 */4 * * *", label: "Every 4 hours" },
  { value: "0 9 * * *", label: "Daily at 09:00" },
  { value: "0 9 * * 1-5", label: "Weekdays at 09:00" },
  { value: "0 8 * * 1", label: "Weekly on Monday" },
] as const;

const IS_MAC = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
const SAVE_KEY = IS_MAC ? "⌘S" : "Ctrl+S";

function SettingRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-2 py-1.5 text-callout">
      <dt className="text-caption text-fg-muted">{label}</dt>
      <dd className="flex min-w-0 items-center text-fg">{children}</dd>
    </div>
  );
}

export function JobDetails({
  loop,
  now,
  agent,
  machine,
  onClose,
  onEdit,
  onDuplicate,
  onDelete,
  offHarness,
  onFix,
  onOpenReview,
  onRunOpened,
  act,
}: {
  loop: Loop;
  now: number;
  agent: string;
  machine: string;
  onClose: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  offHarness?: { id: string; name: string };
  onFix?: (reason: string) => void;
  onOpenReview?: () => void;
  onRunOpened?: (runId: string) => void;
  act: (what: string, run: () => Promise<void>) => void;
}) {
  const returnFocus = useRef<HTMLElement | null>(null);
  const runsRef = useRef<HTMLDivElement>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);
  const [tab, setTab] = useState<"runbook" | "memory" | "changes">("runbook");
  const [memory, setMemory] = useState(loop.pinnedMemory ?? "");
  const [suggest, setSuggest] = useState(loop.suggestImprovements ?? false);
  useEffect(() => {
    setMemory(loop.pinnedMemory ?? "");
    setSuggest(loop.suggestImprovements ?? false);
  }, [loop.pinnedMemory, loop.suggestImprovements]);
  const [prompt, setPrompt] = useState(loop.prompt);
  const [savingPrompt, setSavingPrompt] = useState(false);
  const machines = useMachines((s) => s.machines);
  const local = useLocalIdentity();
  const localName = local.displayName ?? selfName();

  useEffect(() => {
    setPrompt(loop.prompt);
  }, [loop.prompt]);

  useEffect(
    () => () => {
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
    },
    [],
  );

  const state = loopState(loop);
  const running = state === "running";
  const reason = pauseReason(loop);
  const latest = loop.runs[0];
  const latestThread = running ? undefined : runThreadKey(loop, latest, machines, localName);
  const next = !loop.paused && loop.schedule.kind !== "manual" ? loop.nextDueAt : undefined;
  const trimmedPrompt = prompt.trim();
  const memoryDirty =
    memory.trim() !== (loop.pinnedMemory ?? "") || suggest !== (loop.suggestImprovements ?? false);
  const promptDirty = !loop.workflow && (trimmedPrompt !== loop.prompt.trim() || memoryDirty);
  const proposals = suggest
    ? [...new Set(loop.runs.map((r) => r.suggestion).filter((s): s is string => !!s && !prompt.includes(s)))]
    : [];
  const history = loop.runbookHistory ?? [];

  const currentCron = loop.schedule.kind === "cron" ? loop.schedule.expression : null;
  const scheduleOptions =
    currentCron && !SCHEDULE_PRESETS.some((preset) => preset.value === currentCron)
      ? [{ value: currentCron, label: scheduleInWords(loop.schedule) }, ...SCHEDULE_PRESETS]
      : [...SCHEDULE_PRESETS];

  const savePrompt = async () => {
    if (!promptDirty || !trimmedPrompt || savingPrompt) return;
    setSavingPrompt(true);
    try {
      await new Promise<void>((resolve, reject) => {
        act("Autopilot saved", async () => {
          try {
            await saveLoopResult(
              {
                ...loopToDraft(loop),
                prompt: trimmedPrompt,
                ...(memoryDirty ? { pinnedMemory: memory, suggestImprovements: suggest } : {}),
              },
              loop.host,
            );
            resolve();
          } catch (error) {
            reject(error);
            throw error;
          }
        });
      });
    } catch {
      return;
    } finally {
      setSavingPrompt(false);
    }
  };

  const applySchedule = (cron: string) => {
    act("Schedule updated", async () => {
      await saveLoopResult({ ...loopToDraft(loop), cron, manual: false, once: undefined }, loop.host);
    });
  };

  const applyPriority = (priority: LoopPriority) => {
    act(`Priority set to P${priority}`, async () => {
      await saveLoopResult({ ...loopToDraft(loop), priority }, loop.host);
    });
  };

  const toggleEnabled = (enabled: boolean) =>
    act(enabled ? "Resumed" : "Paused", () => setLoopPaused(loop.id, !enabled, loop.host));

  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void savePrompt();
    }
  };

  const jumpToRun = (runId: string) => {
    setHighlightedRunId(runId);
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlightedRunId(null), 2_200);
    requestAnimationFrame(() => {
      runsRef.current
        ?.querySelector(`[data-run-id="${CSS.escape(runId)}"]`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  };

  const retryNote =
    reason && loop.autoRetryAt && loop.autoRetryAt > now
      ? `Auto-retries ${nextRunText({ ...loop, paused: false, nextDueAt: loop.autoRetryAt }, now)}`
      : null;

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-4">
          <Dialog.Content
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              returnFocus.current =
                document.activeElement instanceof HTMLElement ? document.activeElement : null;
              (event.currentTarget as HTMLElement).focus({ preventScroll: true });
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (document.activeElement === document.body) returnFocus.current?.focus();
            }}
            onKeyDown={onKeyDown}
            tabIndex={-1}
            className="elevated pointer-events-auto flex max-h-[min(720px,calc(100vh-40px))] w-[min(960px,calc(100vw-32px))] flex-col overflow-hidden outline-none md:h-[min(680px,calc(100vh-40px))] md:flex-row"
          >
            <section className="flex min-h-0 min-w-0 flex-1 flex-col px-7 pt-6">
              <div className="flex items-center gap-1.5 text-caption text-fg-muted">
                <Folder size={12} className="shrink-0" />
                <span className="truncate">{projectName(loop.workspace) || "Project"}</span>
                <span aria-hidden>/</span>
                <span className="shrink-0">Autopilots</span>
              </div>
              <Dialog.Title className="mt-2 break-words font-semibold text-[22px] leading-snug tracking-tight text-fg">
                {loop.name}
              </Dialog.Title>
              <Dialog.Description className="sr-only">
                Autopilot workspace for {loop.name}. {scheduleInWords(loop.schedule)}.
              </Dialog.Description>

              {loop.workflow ? (
                <div className="mt-5 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pb-4">
                  <div className="flex items-center gap-2 text-caption font-medium text-fg-muted">
                    <span>Workflow</span>
                    <span aria-hidden className="h-px flex-1 bg-border" />
                  </div>
                  <div className="rounded-xl bg-fill-subtle p-4 font-mono text-callout text-fg">
                    .rustcode/workflows/{loop.workflow}.js
                  </div>
                  {loop.args && Object.keys(loop.args).length > 0 && (
                    <pre className="overflow-x-auto rounded-xl bg-code-bg p-3 font-mono text-caption text-fg">
                      {JSON.stringify(loop.args, null, 2)}
                    </pre>
                  )}
                </div>
              ) : (
                <>
                  {!loop.machine && (
                    <div className="mt-4">
                      <Segments
                        label="Autopilot settings"
                        value={tab}
                        onChange={setTab}
                        options={[
                          { value: "runbook", label: "Runbook" },
                          { value: "memory", label: "Memory" },
                          {
                            value: "changes",
                            label: proposals.length ? `Improvements · ${proposals.length}` : "Improvements",
                          },
                        ]}
                      />
                    </div>
                  )}
                  {tab === "memory" ? (
                    <div className="mt-5 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pb-3 text-callout">
                      <label className="font-medium" htmlFor="pinned-memory">
                        Pinned memory
                      </label>
                      <p className="text-caption text-fg-muted">
                        Keep facts and feedback here for every run. Clear the field and save to forget them.
                      </p>
                      <textarea
                        id="pinned-memory"
                        rows={4}
                        disabled={savingPrompt || running}
                        className="min-h-24 resize-y rounded-xl bg-fill-subtle p-3"
                        value={memory}
                        onChange={(event) => setMemory(event.target.value)}
                        placeholder="What should this autopilot remember?"
                      />
                      <h3 className="mt-2 font-medium">Recent run notes</h3>
                      {loop.threadId ? (
                        <p className="text-fg-muted">Runs share their thread history.</p>
                      ) : loop.runs.some((run) => run.note) ? (
                        loop.runs
                          .filter((run) => run.note)
                          .slice(0, 20)
                          .map((run) => (
                            <div key={run.id} className="flex items-start gap-3 border-t border-border pt-3">
                              <p className="flex-1 break-words">{run.note}</p>
                              <Pill
                                size="sm"
                                quiet
                                disabled={running || savingPrompt || memory.includes(run.note ?? "")}
                                onClick={() =>
                                  setMemory([memory.trim(), run.note].filter(Boolean).join("\n"))
                                }
                              >
                                Pin
                              </Pill>
                            </div>
                          ))
                      ) : (
                        <p className="text-fg-muted">Notes appear after a run records what it checked.</p>
                      )}
                    </div>
                  ) : tab === "changes" ? (
                    <div className="mt-5 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pb-3 text-callout">
                      <label className="flex items-center gap-2 font-medium">
                        <input
                          type="checkbox"
                          checked={suggest}
                          disabled={running || savingPrompt}
                          onChange={(event) => setSuggest(event.target.checked)}
                        />
                        Suggest improvements during runs
                      </label>
                      <p className="text-caption text-fg-muted">
                        Review a suggestion in the runbook, then save to apply it. No extra runs are
                        scheduled.
                      </p>
                      {proposals.map((s) => (
                        <div
                          key={s}
                          className="flex flex-col items-start gap-3 rounded-xl bg-fill-subtle p-4"
                        >
                          <p className="break-words">{s}</p>
                          <Pill
                            disabled={running || savingPrompt}
                            onClick={() => {
                              setPrompt(`${trimmedPrompt}\n\n${s}`);
                              setTab("runbook");
                            }}
                          >
                            Review in runbook
                          </Pill>
                        </div>
                      ))}
                      {suggest && !proposals.length && <p className="text-fg-muted">No suggestions yet.</p>}
                      <h3 className="mt-2 font-medium">Previous runbooks</h3>
                      {!history.length && (
                        <p className="text-fg-muted">
                          Save a runbook change to keep its previous version here.
                        </p>
                      )}
                      {history.map((old, index) => (
                        <details key={`${index}-${old}`} className="border-t border-border pt-3">
                          <summary className="cursor-pointer">
                            {index === 0 ? "Most recent version" : `${index + 1} changes ago`}
                          </summary>
                          <p className="my-3 whitespace-pre-wrap break-words">{old}</p>
                          <Pill
                            disabled={promptDirty || running || savingPrompt}
                            onClick={() => {
                              setPrompt(old);
                              setTab("runbook");
                            }}
                          >
                            Restore as draft
                          </Pill>
                        </details>
                      ))}
                    </div>
                  ) : (
                    <>
                      <div className="mt-5 flex items-center gap-2 text-caption font-medium text-fg-muted">
                        <span>Instructions</span>
                        <span aria-hidden className="h-px flex-1 bg-border" />
                        {prompt && <CopyButton text={prompt} label="Copy runbook" />}
                      </div>
                      <textarea
                        value={prompt}
                        onChange={(event) => setPrompt(event.target.value)}
                        aria-label="Runbook"
                        disabled={savingPrompt || running}
                        placeholder="Describe what this autopilot should check…"
                        className="mt-2 min-h-36 flex-1 resize-none border-0 bg-transparent p-0 text-[14.5px] leading-relaxed text-fg outline-none placeholder:text-fg-faint disabled:opacity-70"
                      />
                      {loop.script && (
                        <div className="mt-3 flex flex-col gap-1.5 border-t border-border pt-3">
                          <div className="flex items-center justify-between gap-2 text-caption text-fg-muted">
                            <span className="inline-flex items-center gap-1.5 font-medium">
                              <Terminal size={12} />
                              Pre-check script
                            </span>
                            <CopyButton text={loop.script} label="Copy script" />
                          </div>
                          <pre className="max-h-24 overflow-y-auto rounded-lg bg-code-bg p-3 font-mono text-caption text-fg whitespace-pre-wrap break-words">
                            {loop.script}
                          </pre>
                        </div>
                      )}
                    </>
                  )}
                  <div className="mt-2 flex h-12 shrink-0 items-center gap-2 border-t border-border text-caption text-fg-muted">
                    {promptDirty || savingPrompt ? (
                      <>
                        <span className="text-fg">{savingPrompt ? "Saving…" : "Unsaved changes"}</span>
                        <span className="flex-1" />
                        <Pill
                          size="sm"
                          quiet
                          disabled={savingPrompt}
                          onClick={() => {
                            setPrompt(loop.prompt);
                            setMemory(loop.pinnedMemory ?? "");
                            setSuggest(loop.suggestImprovements ?? false);
                          }}
                        >
                          Discard
                        </Pill>
                        <Pill
                          size="sm"
                          prominent
                          disabled={savingPrompt || !trimmedPrompt}
                          onClick={() => void savePrompt()}
                        >
                          Save <span className="opacity-70">{SAVE_KEY}</span>
                        </Pill>
                      </>
                    ) : (
                      <>
                        <Check size={13} className="text-success" />
                        <span className="truncate">Saved</span>
                        <span className="flex-1" />
                        <Kbd>{SAVE_KEY}</Kbd>
                        <span className="hidden sm:inline">saves changes</span>
                      </>
                    )}
                  </div>
                </>
              )}
            </section>

            <aside className="flex w-full shrink-0 flex-col border-t border-border bg-fill-subtle/50 md:min-h-0 md:w-[348px] md:border-t-0 md:border-l">
              <div className="flex items-center gap-2 px-5 pt-4 pb-2">
                <Switch
                  checked={!loop.paused}
                  label={`${loop.paused ? "Resume" : "Pause"} ${loop.name}`}
                  onChange={toggleEnabled}
                />
                <span className="font-medium text-callout text-fg">
                  {running ? "Running" : !loop.paused ? "Active" : reason ? "Paused" : "Off"}
                </span>
                <span className="flex-1" />
                <DropdownMenu.Root modal={false}>
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      aria-label="More autopilot actions"
                      className="inline-flex size-7 rc-icon-button"
                    >
                      <Ellipsis size={14} />
                    </button>
                  </DropdownMenu.Trigger>
                  <MenuContent align="end">
                    <DropdownMenu.Item className={menuItem} onSelect={onEdit}>
                      <Pencil size={13} className="text-fg-muted" /> Advanced settings…
                    </DropdownMenu.Item>
                    <DropdownMenu.Item className={menuItem} onSelect={onDuplicate}>
                      <Copy size={13} className="text-fg-muted" /> Duplicate
                    </DropdownMenu.Item>
                    {latestThread && (
                      <DropdownMenu.Item
                        className={menuItem}
                        onSelect={() => {
                          if (latest) onRunOpened?.(latest.id);
                          onClose();
                          selectThread(latestThread);
                        }}
                      >
                        <ArrowUpRight size={13} className="text-fg-muted" /> Open latest run
                      </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Separator className={menuSeparator} />
                    <DropdownMenu.Item className={cx(menuItem, menuItemDanger)} onSelect={onDelete}>
                      <Trash2 size={13} /> Delete autopilot
                    </DropdownMenu.Item>
                  </MenuContent>
                </DropdownMenu.Root>
                <Dialog.Close asChild>
                  <button type="button" aria-label="Close" className="inline-flex size-7 rc-icon-button">
                    <X size={14} />
                  </button>
                </Dialog.Close>
              </div>

              <div
                ref={runsRef}
                className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 pt-2 pb-4"
              >
                <div>
                  <div className="text-caption text-fg-muted">
                    {running ? "Status" : reason ? "Paused by failures" : "Next run"}
                  </div>
                  <div className="mt-1 tabular font-semibold text-title leading-tight tracking-tight text-fg">
                    {running ? "Running now" : reason ? "Needs attention" : nextRunText(loop, now)}
                  </div>
                  {reason ? (
                    <div className="mt-2">
                      <Callout
                        tone="danger"
                        action={
                          latest?.signedOut ? (
                            <Pill
                              size="sm"
                              onClick={() => {
                                onClose();
                                openSettings("agents");
                              }}
                            >
                              Sign in
                            </Pill>
                          ) : undefined
                        }
                      >
                        {reason}
                        {retryNote ? ` · ${retryNote}` : ""}
                      </Callout>
                    </div>
                  ) : (
                    <div className="mt-0.5 truncate text-caption text-fg-muted">
                      {next !== undefined ? FULL_RUN_FORMAT.format(next) : scheduleInWords(loop.schedule)}
                    </div>
                  )}
                </div>

                <dl className="flex flex-col border-t border-border pt-2">
                  <SettingRow label="Schedule">
                    {loop.schedule.kind === "cron" && loop.schedule.additional?.length ? (
                      <Pill size="sm" quiet onClick={onEdit}>
                        {loop.schedule.additional.length + 1} schedules
                      </Pill>
                    ) : loop.schedule.kind === "cron" ? (
                      <Select
                        label="Schedule"
                        value={loop.schedule.expression}
                        options={scheduleOptions}
                        onChange={applySchedule}
                        className="h-7 max-w-full rounded-md bg-transparent px-1.5 hover:bg-fill"
                      />
                    ) : (
                      <span className="flex items-center gap-1.5 text-callout text-fg">
                        {loop.webhook && <Webhook size={12} className="text-fg-muted" />}
                        {scheduleInWords(loop.schedule)}
                      </span>
                    )}
                  </SettingRow>
                  {!loop.machine && !loop.workflow && !loop.threadId && (
                    <SettingRow label="Results">
                      <Pill quiet size="sm" onClick={onEdit}>
                        {loop.results === "all"
                          ? "Keep all"
                          : loop.results === "history"
                            ? "History"
                            : "Smart"}
                      </Pill>
                    </SettingRow>
                  )}
                  <SettingRow label="Priority">
                    <Select
                      label="Priority"
                      value={String(loop.priority)}
                      options={LOOP_PRIORITIES.map((level) => ({
                        value: String(level),
                        label: `P${level} · ${level === 1 ? "Essential" : level === 2 ? "High" : level === 3 ? "Normal" : "Niche"}`,
                      }))}
                      onChange={(value) => applyPriority(Number(value) as LoopPriority)}
                      className="h-7 max-w-full rounded-md bg-transparent px-1.5 hover:bg-fill"
                    />
                  </SettingRow>
                  <SettingRow label="Agent">
                    <span className="truncate text-callout text-fg">{agent || "Default harness"}</span>
                  </SettingRow>
                  <SettingRow label="Machine">
                    <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-fg-muted">
                      <Server size={12} className="shrink-0 text-fg-muted" />
                      <span className="truncate">{machine}</span>
                    </span>
                  </SettingRow>
                  <SettingRow label="Access">
                    {loop.readOnly ? (
                      <span className="inline-flex items-center gap-1.5 text-fg-muted">
                        <Shield size={12} className="shrink-0" />
                        Read-only
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-warning">
                        <ShieldAlert size={12} className="shrink-0" />
                        Full access
                      </span>
                    )}
                  </SettingRow>
                </dl>

                <div className="flex flex-col gap-2 border-t border-border pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-caption text-fg-muted">
                      Recent runs · {loop.runs.length}
                    </span>
                    {onOpenReview && (
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onOpenReview();
                        }}
                        className="text-caption text-accent hover:underline"
                      >
                        Open Review
                      </button>
                    )}
                  </div>
                  <RunTimelineStrip runs={loop.runs} now={now} onSelectRun={jumpToRun} />
                  <RunList
                    runs={loop.runs.slice(0, 8)}
                    now={now}
                    highlightedRunId={highlightedRunId}
                    threadOf={(run) => runThreadKey(loop, run, machines, localName)}
                    onOpenThread={(runId) => {
                      onRunOpened?.(runId);
                      onClose();
                    }}
                  />
                </div>
              </div>

              <div className="flex items-center gap-2 border-t border-border px-5 py-3">
                {offHarness ? (
                  <Pill
                    size="sm"
                    prominent
                    onClick={() =>
                      act(`Turned on ${offHarness.name}`, () => enableJobHarness(loop, offHarness))
                    }
                  >
                    Turn on {offHarness.name}
                  </Pill>
                ) : (
                  reason &&
                  onFix &&
                  !latest?.signedOut && (
                    <Pill
                      prominent
                      className="flex-1 justify-center"
                      onClick={() => {
                        onClose();
                        onFix(reason);
                      }}
                    >
                      Fix in chat
                    </Pill>
                  )
                )}
                {running ? (
                  <Pill
                    danger
                    className="flex-1 justify-center"
                    onClick={() => act("Stopped run", () => cancelLoopRun(loop.id, loop.host))}
                  >
                    <SquareStop size={13} />
                    Stop run
                  </Pill>
                ) : (
                  <Pill
                    prominent={!reason}
                    className="flex-1 justify-center"
                    onClick={() => act("Started a run", () => runLoopNow(loop.id, loop.host))}
                  >
                    {running ? <Spinner size={12} /> : <Play size={13} />}
                    Run now
                  </Pill>
                )}
              </div>
            </aside>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
