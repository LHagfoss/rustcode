import { Tooltip } from "radix-ui";
import { useMemo } from "react";
import { leftPercent, resetLabel, shownWindow, type UsageWindow, windowTitle } from "../acp/rustcode";
import { modelName } from "../acp/types";
import { useHoverTip } from "../lib/hover";
import { catalogModelTitle } from "../lib/modelNames";
import { currentChoice } from "../state/harness";
import { planNow, visiblePlanWindows } from "../state/planUsage";
import { type AppState, harnessOf, openSettings, planKeyFor, useApp, useShortcutHint } from "../state/store";
import { HarnessIcon, harnessMeterColor } from "./HarnessIcon";
import { Gauge } from "./icons";
import { composeTipTrigger, cx, Pill, surfaceCollisionPadding, TipAnchor, tipSurface } from "./primitives";

export interface SidebarUsageEntry {
  key: string;
  harness: string;
  name: string;
  plan?: string;
  windows: UsageWindow[];
  active: boolean;
}

export interface SidebarUsageSummary {
  harness?: string;
  label?: string;
  left?: number;
  windowLabel?: string;
  entries: SidebarUsageEntry[];
}

type SidebarUsageState = Pick<
  AppState,
  | "selectedId"
  | "sessions"
  | "threads"
  | "planUsage"
  | "planCache"
  | "harnesses"
  | "newThread"
  | "newThreadAccount"
  | "signedOutLogins"
>;

function sortWindows(windows: readonly UsageWindow[]): UsageWindow[] {
  return [...windows].sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity));
}

function harnessTitle(harness: string, harnesses: AppState["harnesses"]): string {
  const found = harnesses?.harnesses.find((item) => item.id === harness);
  if (found?.name) return found.name;
  if (harness === "claude-code") return "Claude";
  if (harness === "codex") return "Codex";
  if (harness === "antigravity") return "Antigravity";
  return harness;
}

function lastUsedThreadId(sessions: AppState["sessions"]): string | undefined {
  let latest: AppState["sessions"][number] | undefined;
  for (const session of sessions) {
    if (!latest || (session.updatedAt ?? 0) > (latest.updatedAt ?? 0)) latest = session;
  }
  return latest?.id;
}

function leftTint(left: number): string {
  return left < 5 ? "text-danger" : left < 20 ? "text-warning" : "text-fg";
}

function meterColor(harness: string, name: string, left: number): string {
  return left < 5 ? "var(--rc-danger)" : left < 20 ? "var(--rc-warning)" : harnessMeterColor(harness, name);
}

/** Projects the active or most recently used thread's harness/model and all cached plan limits for the sidebar footer. */
export function resolveSidebarUsage(state: SidebarUsageState, now = Date.now()): SidebarUsageSummary {
  const threadId = state.selectedId ?? lastUsedThreadId(state.sessions);
  const activeHarness = harnessOf(state, threadId);
  const activeKey = planKeyFor(state, threadId);
  const activeSession = threadId ? state.sessions.find((session) => session.id === threadId) : undefined;
  const activeThread = threadId ? state.threads[threadId] : undefined;
  const rawModel = currentChoice(activeThread, activeSession).model;
  const harnessEntry = activeHarness
    ? state.harnesses?.harnesses.find((item) => item.id === activeHarness)
    : undefined;
  const activeModel = rawModel
    ? (catalogModelTitle(rawModel, harnessEntry) ?? modelName(rawModel))
    : undefined;

  const entries: SidebarUsageEntry[] = [];
  for (const [key, cached] of Object.entries(state.planCache)) {
    const folded = planNow(cached, now);
    if (!folded?.windows.length) continue;
    const harness = cached.harness ?? cached.source;
    const windows = sortWindows(visiblePlanWindows(harness, folded.windows));
    entries.push({
      key,
      harness,
      name: cached.name ?? harnessTitle(harness, state.harnesses),
      plan: cached.plan,
      windows,
      active: key === activeKey,
    });
  }

  const own = threadId ? planNow(state.planUsage[threadId], now) : undefined;
  if (own?.windows.length) {
    const harness = activeHarness ?? own.source;
    const windows = sortWindows(visiblePlanWindows(harness, own.windows));
    const existing = entries.find(
      (entry) => entry.key === activeKey || (!activeKey && entry.harness === harness),
    );
    if (existing) {
      existing.windows = windows;
      existing.active = true;
    } else {
      entries.unshift({
        key: activeKey ?? `thread:${threadId}`,
        harness,
        name: activeModel ?? harnessTitle(harness, state.harnesses),
        windows,
        active: true,
      });
    }
  }

  if (!entries.some((entry) => entry.active) && activeHarness) {
    const byHarness = entries.find((entry) => entry.harness === activeHarness);
    if (byHarness) byHarness.active = true;
  }

  entries.sort((a, b) => Number(b.active) - Number(a.active));
  const primary = entries.find((entry) => entry.active) ?? entries[0];
  const primaryWindow = primary
    ? shownWindow({ source: primary.harness, windows: primary.windows })
    : undefined;
  const label =
    activeModel ??
    primary?.name ??
    (activeHarness && activeHarness !== "rustcode"
      ? harnessTitle(activeHarness, state.harnesses)
      : undefined);

  return {
    harness: primary?.harness ?? (activeHarness && activeHarness !== "rustcode" ? activeHarness : undefined),
    label,
    left: primaryWindow ? leftPercent(primaryWindow) : undefined,
    windowLabel: primaryWindow ? primaryWindow.label || windowTitle(primaryWindow) : undefined,
    entries,
  };
}

/**
 * Right-aligned usage pill in the sidebar footer: shows the active or last-used
 * model/harness with its current window remaining, and reveals all cached plan
 * limits on hover.
 */
export function SidebarUsageButton() {
  const selectedId = useApp((s) => s.selectedId);
  const sessions = useApp((s) => s.sessions);
  const threads = useApp((s) => s.threads);
  const planUsage = useApp((s) => s.planUsage);
  const planCache = useApp((s) => s.planCache);
  const harnesses = useApp((s) => s.harnesses);
  const newThread = useApp((s) => s.newThread);
  const newThreadAccount = useApp((s) => s.newThreadAccount);
  const signedOutLogins = useApp((s) => s.signedOutLogins);
  const usageKey = useShortcutHint("usage");
  const tip = useHoverTip("card");

  const summary = useMemo(
    () =>
      resolveSidebarUsage({
        selectedId,
        sessions,
        threads,
        planUsage,
        planCache,
        harnesses,
        newThread,
        newThreadAccount,
        signedOutLogins,
      }),
    [
      selectedId,
      sessions,
      threads,
      planUsage,
      planCache,
      harnesses,
      newThread,
      newThreadAccount,
      signedOutLogins,
    ],
  );

  const compact = summary.left === undefined && !summary.label;
  const anchor = tip.open ? tip.triggerRef.current : null;
  const pillColor =
    summary.left !== undefined
      ? meterColor(summary.harness ?? "", summary.label ?? "", summary.left)
      : undefined;

  const button = compact ? (
    <button
      type="button"
      aria-label="Usage"
      onClick={() => openSettings("usage")}
      className="flex h-8 w-8 items-center justify-center rounded-full text-fg-muted hover:bg-fill-subtle hover:text-fg"
    >
      <Gauge size={16} />
    </button>
  ) : (
    <Pill
      size="md"
      aria-label="Usage"
      onClick={() => openSettings("usage")}
      className="relative h-8 min-w-0 max-w-[144px] gap-1.5 overflow-hidden px-3 text-caption"
    >
      {summary.harness ? (
        <HarnessIcon id={summary.harness} name={summary.label} size={14} className="shrink-0" />
      ) : (
        <Gauge size={14} className="shrink-0" />
      )}
      {summary.label && <span className="min-w-0 truncate font-medium text-fg">{summary.label}</span>}
      {summary.left !== undefined && (
        <span className={cx("shrink-0 font-semibold tabular", leftTint(summary.left))}>{summary.left}%</span>
      )}
      {summary.left !== undefined && (
        <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-fill">
          <span
            className="block h-full opacity-85"
            style={{ width: `${summary.left}%`, backgroundColor: pillColor }}
          />
        </span>
      )}
    </Pill>
  );

  return (
    <>
      {composeTipTrigger(button, tip.triggerProps)}
      {anchor?.isConnected && (
        <Tooltip.Root open disableHoverableContent>
          <Tooltip.Trigger asChild>
            <TipAnchor el={anchor} />
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Content
              side="top"
              align="end"
              sideOffset={8}
              collisionPadding={surfaceCollisionPadding}
              role="group"
              aria-label="Plan limits"
              className={cx(
                tipSurface,
                "pointer-events-none z-40 flex max-h-[420px] w-[276px] flex-col gap-3 overflow-hidden p-3",
                tip.tookOver && "animate-none!",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-callout text-fg">Plan limits</span>
                {usageKey && <span className="text-caption text-fg-muted">{usageKey}</span>}
              </div>
              {summary.entries.length > 0 ? (
                <div className="flex flex-col gap-3">
                  {summary.entries.map((entry) => (
                    <div key={entry.key} className="flex flex-col gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <HarnessIcon id={entry.harness} name={entry.name} size={14} className="shrink-0" />
                        <span className="min-w-0 truncate font-medium text-caption text-fg">
                          {entry.name}
                        </span>
                        {entry.plan && (
                          <span className="shrink-0 rounded-md bg-fill-subtle px-1.5 py-0.5 text-caption text-fg-muted">
                            {entry.plan}
                          </span>
                        )}
                        {entry.active && (
                          <span className="ml-auto size-1.5 shrink-0 rounded-full bg-accent" aria-hidden />
                        )}
                      </div>
                      <div className="flex flex-col gap-1">
                        {entry.windows.map((window, index) => {
                          const left = leftPercent(window);
                          const title = window.label || windowTitle(window);
                          const reset = resetLabel(window);
                          const barColor = meterColor(entry.harness, entry.name, left);
                          return (
                            <div key={`${title}-${index}`} className="flex flex-col gap-1">
                              <div className="flex items-baseline gap-1.5 text-caption">
                                <span className="truncate text-fg-muted">{title}</span>
                                {reset && <span className="shrink-0 text-fg-faint">{reset}</span>}
                                <span
                                  className={cx("ml-auto shrink-0 font-semibold tabular", leftTint(left))}
                                >
                                  {left}%
                                </span>
                              </div>
                              <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-fill">
                                <span
                                  aria-hidden
                                  className="absolute inset-y-0 left-0 rounded-full opacity-85"
                                  style={{ width: `${left}%`, backgroundColor: barColor }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <span className="text-caption text-fg-muted">Click to view plan limits.</span>
              )}
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip.Root>
      )}
    </>
  );
}
