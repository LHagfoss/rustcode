// Settings › Usage: every subscription across this computer and its paired
// machines, merged by subscription under "All machines" (or inspected per
// machine). Local logins come from `_rustcode/usage/plans`, and each connected
// machine's own subscriptions come from `_rustcode/usage/shared` (numbers plus
// an opaque account fingerprint, never credentials). The page reads again by
// itself every three minutes while its window is visible (and at once when it
// comes back after longer than that), so the numbers and the read time move on
// their own; Refresh reads now, past the engine's minute of cache, across every
// connected machine. Opening the page and Refresh are explicit looks: every
// login, in one read. The page's own timer is a background read like the app's
// poll — the default login and the account of the thread on screen, never a
// login nothing was read for or one a failed read paused — and it waits longer
// after a read that failed.

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  leftPercent,
  parsePlans,
  resetLabel,
  type UsagePlan,
  type UsageWindow,
  windowTitle,
} from "../acp/rustcode";
import { Method } from "../acp/types";
import { paceLabel, planPace } from "../lib/planPace";
import {
  groupMergedPlans,
  type HostPlans,
  type MachineScope,
  type MergedUsagePlan,
  mergeUsagePlans,
  planProvenance,
  sharedPlans,
} from "../state/fleetUsage";
import { accountDisplayName, usageRows } from "../state/logins";
import {
  beginPageRead,
  cachedPage,
  commitPage,
  isLatestPageRead,
  type PageAnswer,
  sameValue,
} from "../state/pageCache";
import { visiblePlanWindows } from "../state/planUsage";
import { usePref } from "../state/sidebarPrefs";
import {
  accountOn,
  backgroundPlansAsk,
  commitPlansAnswer,
  connectionFor,
  harnessOf,
  openSettingAt,
  openSettings,
  PLAN_CACHE_POLL_MS,
  request,
  useApp,
} from "../state/store";
import { relativeAge } from "../state/thread";
import { LOCAL_HOST } from "../state/threadKeys";
import {
  filterVisiblePlans,
  normalizeHiddenAccounts,
  toggleHiddenAccount,
  USAGE_HIDDEN_ACCOUNTS,
  USAGE_LAYOUT,
  usageAccountKey,
  usageLayout,
  visibleUsageGroups,
} from "../state/usageLayout";
import {
  answeredPlans,
  failureText,
  oneReadAtATime,
  USAGE_PLANS_KEY,
  type UsageAnswer,
  usageView,
  watchUsageRefresh,
} from "../state/usagePage";
import { Fold } from "./Fold";
import { HarnessIcon, harnessMeterColor } from "./HarnessIcon";
import { ArrowUpRight, EyeOff, Gauge, RefreshCw } from "./icons";
import { SlidersHorizontal } from "./iconsExtra";
import { Skeleton, Spinner, Tooltip } from "./primitives";
import {
  Action,
  Group,
  IconAction,
  Row,
  Select,
  SettingsHeaderActions,
  SettingsTitleMeta,
} from "./settingsKit";
import { UsageControls } from "./UsageControls";
import { UsageReset } from "./UsageReset";

/** One page read, optionally bypassing the cache as an explicit look. */
interface PageRead {
  force: boolean;
  asked: boolean;
}

interface RemoteRead {
  plans: UsagePlan[];
  readAt: number;
}

/**
 * Each paired machine's last answer, kept in memory like `state/pageCache.ts`'s,
 * so reopening the page draws its rows at once and reads again behind them
 * instead of showing a skeleton (or no Antigravity card) until it answers.
 */
const remoteReads: Record<string, RemoteRead> = {};

/**
 * How soon to ask again when an answer's numbers are the last good read while
 * a new one runs on the engine (`refreshing`): Antigravity answers at once
 * from them and reads `agy` behind them, which takes a few seconds.
 */
const REFRESHING_REREAD_MS = 4_000;

const isRefreshing = (plans: readonly UsagePlan[]) => plans.some((plan) => plan.refreshing);

export { visiblePlanWindows };

export function UsagePage() {
  const status = useApp((s) => s.engine.phase);
  const connectedHosts = useApp((s) => s.connectedHosts);
  const machineNames = useApp((s) => s.machineNames);
  const [editing, setEditing] = useState(false);
  const [raw, save] = usePref<unknown>(USAGE_LAYOUT, null);
  const [rawHiddenAccounts, saveHiddenAccounts] = usePref<unknown>(USAGE_HIDDEN_ACCOUNTS, []);
  const [scope, setScope] = useState<MachineScope>("all");
  const [answer, setAnswer] = useState<PageAnswer<UsageAnswer> | null>(
    () => cachedPage<UsageAnswer>(USAGE_PLANS_KEY) ?? null,
  );
  const [byHost, setByHost] = useState<Record<string, RemoteRead>>(() => ({ ...remoteReads }));
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // `force` is Refresh: the machine reads its Antigravity CLI again now (its
  // other logins stay on its minute of cache, `_rustcode/usage/shared`).
  const readMachines = useCallback(async (hosts: readonly string[], force = false) => {
    if (!hosts.length) return;
    // Rows already on screen refresh quietly: only Refresh, or a machine with
    // nothing drawn yet, spins the button.
    const spin = force || hosts.some((host) => !remoteReads[host]);
    if (spin) setRemoteLoading(true);
    try {
      await Promise.all(
        hosts.map(async (host) => {
          const conn = connectionFor(host);
          if (!conn) return;
          try {
            const result = await conn.request(Method.usageShared, force ? { force: true } : {}, 20_000);
            const plans = sharedPlans(result);
            const read = { plans, readAt: Date.now() };
            remoteReads[host] = read;
            setByHost((was) => ({ ...was, [host]: read }));
          } catch {
            // A machine whose engine predates `_rustcode/usage/shared` or drops mid-read stays silent.
          }
        }),
      );
    } finally {
      if (spin) setRemoteLoading(false);
    }
  }, []);

  // One read at a time: the interval and a press of Refresh never double a
  // Keychain read or an Anthropic request. An explicit look that comes while a
  // read is in flight
  // runs once it ends instead of being dropped (`oneReadAtATime`).
  const readPage = async ({ force, asked }: PageRead): Promise<boolean> => {
    const token = beginPageRead(USAGE_PLANS_KEY);
    setLoading(true);
    try {
      // Showing this page (or Refresh) is the explicit look that also reads
      // each account's own sign-in at once (`claudeAccounts`); Refresh forces
      // the read past the engine's minute of cache, so a sign-in renewed in
      // Claude Code shows now rather than after that minute.
      //
      // The page's own interval passes `asked: false`, and then it asks like
      // every other background read (`backgroundPlansAsk`, `state/plans.ts`):
      // the default login and the account of the thread on screen, never one a failed read paused, so a Deny cannot prompt
      // every three minutes and a named login the user never asked about is
      // never read from the Keychain.
      const ask = asked ? { claude: true, claudeAccounts: true } : backgroundPlansAsk();
      const plans = parsePlans(
        await request(
          Method.usagePlans,
          { ...ask, antigravity: true, ...(force ? { force: true } : {}) },
          20_000,
        ),
      );
      // A whole read (every login) replaces the list; the interval's partial read
      // keeps the rows it did not ask, so a named login's numbers stay on
      // screen instead of vanishing.
      const shownPage = cachedPage<UsageAnswer>(USAGE_PLANS_KEY);
      const shown = shownPage?.data.plans ?? [];
      const whole = asked;
      // A background read answers part of the page: the default
      // login and one account, not every named login, so the foot keeps the
      // time of the last whole read instead of saying "just now" over rows it
      // did not ask.
      const partial = !asked;
      const next = commitPage(
        USAGE_PLANS_KEY,
        token,
        { plans: answeredPlans(shown, plans, whole), asked: whole },
        partial ? shownPage?.readAt : undefined,
      );
      if (!next) return true;
      // The same answer fills the cache the composer's meter reads, and asking
      // here is what lets the background poll read Claude again after a pause.
      // A background read never clears a pause (`asked`), or a Deny would stop
      // holding.
      // Antigravity's quota groups apply to different sets of models.
      commitPlansAnswer(
        plans.filter((plan) => plan.harness !== "antigravity"),
        whole,
      );
      // An answer equal to what is drawn keeps its list and rows, so the bars do
      // not re-animate; only the foot's read time changes.
      setAnswer((current) =>
        current && sameValue(current.data, next.data) ? { data: current.data, readAt: next.readAt } : next,
      );
      setError(null);
      return true;
    } catch (e) {
      if (isLatestPageRead(USAGE_PLANS_KEY, token)) setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      if (isLatestPageRead(USAGE_PLANS_KEY, token)) setLoading(false);
    }
  };
  // Made once: `readPage` uses only state setters and module state, which do
  // not change between renders.
  const [reads] = useState(() => oneReadAtATime<PageRead>(readPage));
  const load = useCallback(
    (force: boolean, asked = true): Promise<boolean> => reads.run({ force, asked }, asked),
    [reads],
  );
  useEffect(() => {
    if (status !== "ready") {
      // The engine went away, and with it its answers: draw nothing from it.
      setAnswer(cachedPage<UsageAnswer>(USAGE_PLANS_KEY) ?? null);
      setError(null);
      setLoading(false);
      return;
    }
    const cached = cachedPage<UsageAnswer>(USAGE_PLANS_KEY) ?? null;
    const view = usageView(cached, null);
    if (view.fetch) void load(view.force);
  }, [status, load]);
  // Read connected machines on open and on the same poll interval while visible.
  useEffect(() => {
    if (!connectedHosts.length) return;
    void readMachines(connectedHosts);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void readMachines(connectedHosts);
    }, PLAN_CACHE_POLL_MS);
    return () => clearInterval(timer);
  }, [connectedHosts, readMachines]);
  // Numbers answered while a new read runs behind them (`refreshing`): ask
  // again shortly, so the new ones replace them without a press of Refresh.
  const localRefreshing = !!answer && isRefreshing(answer.data.plans);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each answer that still says refreshing asks once more
  useEffect(() => {
    if (status !== "ready" || !localRefreshing) return;
    const timer = setTimeout(() => void load(false, false), REFRESHING_REREAD_MS);
    return () => clearTimeout(timer);
  }, [status, localRefreshing, answer, load]);
  const remoteRefreshing = connectedHosts.filter((host) => {
    const read = byHost[host];
    return read && isRefreshing(read.plans);
  });
  const remoteRefreshingKey = remoteRefreshing.join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the hosts and their answers
  useEffect(() => {
    if (!remoteRefreshing.length) return;
    const timer = setTimeout(() => void readMachines(remoteRefreshing), REFRESHING_REREAD_MS);
    return () => clearTimeout(timer);
  }, [remoteRefreshingKey, byHost, readMachines]);
  // The page keeps itself current: a background read every three minutes while
  // its window is visible, one on coming back after being hidden longer than
  // that, and a longer wait after one that failed. The numbers, the bars and
  // the foot's read time then move without a press; a press of Refresh reads now
  // instead, past the engine's minute of cache. The tick reads even when the
  // app's own poll just filled the cache: the rows on screen come from this
  // read, and the engine shares a read that is already under way.
  useEffect(() => {
    if (status !== "ready") return;
    return watchUsageRefresh({
      read: () => load(false, false),
      reading: () => reads.busy(),
      visible: () => document.visibilityState === "visible",
      readAt: () => cachedPage<UsageAnswer>(USAGE_PLANS_KEY)?.readAt ?? null,
      everyMs: PLAN_CACHE_POLL_MS,
    });
  }, [status, load, reads.busy]);
  // A thread still on the harness's own login ("Original login") keeps its row:
  // dropping it would leave Settings › Usage with nothing for that thread.
  const keepOwnLogin = useApp((s) => {
    const thread = s.selectedId ?? undefined;
    const harness = harnessOf(s, thread);
    return (harness === "claude-code" || harness === "codex") && !accountOn(s, thread) ? harness : false;
  });
  const view = usageView(answer, error);
  const effectiveScope: MachineScope =
    scope === "all" || scope === LOCAL_HOST || connectedHosts.includes(scope) ? scope : "all";
  const hasConnected = connectedHosts.length > 0;

  const localRows = useMemo(
    () => (view.plans ? usageRows(view.plans, keepOwnLogin).plans : null),
    [view.plans, keepOwnLogin],
  );

  const displayed = useMemo((): {
    entries: MergedUsagePlan[];
    readAt: number | null;
    showProvenance: boolean;
  } | null => {
    if (effectiveScope !== "all" && effectiveScope !== LOCAL_HOST) {
      const remote = byHost[effectiveScope];
      if (!remote) return null;
      const name = machineNames[effectiveScope] ?? effectiveScope;
      return {
        entries: remote.plans.map((plan, idx) => ({
          key: `${effectiveScope}:${plan.id}:${idx}`,
          plan,
          winnerHost: effectiveScope,
          winnerMachine: name,
          sources: [{ host: effectiveScope, machine: name, status: plan.status, readAt: remote.readAt }],
        })),
        readAt: remote.readAt,
        showProvenance: false,
      };
    }
    if (!localRows) return null;
    if (effectiveScope === LOCAL_HOST || !hasConnected) {
      return {
        entries: localRows.map((plan, idx) => ({
          key: `local:${plan.id}:${idx}`,
          plan,
          winnerHost: LOCAL_HOST,
          winnerMachine: "This computer",
          sources: [
            {
              host: LOCAL_HOST,
              machine: "This computer",
              status: plan.status,
              readAt: view.readAt ?? undefined,
            },
          ],
        })),
        readAt: view.readAt,
        showProvenance: false,
      };
    }
    const hosts: HostPlans[] = [
      {
        host: LOCAL_HOST,
        machine: "This computer",
        plans: localRows,
        readAt: view.readAt ?? undefined,
      },
    ];
    let latestRead = view.readAt ?? 0;
    for (const host of connectedHosts) {
      const remote = byHost[host];
      if (!remote) continue;
      latestRead = Math.max(latestRead, remote.readAt);
      hosts.push({
        host,
        machine: machineNames[host] ?? host,
        plans: remote.plans,
        readAt: remote.readAt,
      });
    }
    return {
      entries: mergeUsagePlans(hosts),
      readAt: latestRead || view.readAt,
      showProvenance: true,
    };
  }, [effectiveScope, localRows, hasConnected, connectedHosts, byHost, machineNames, view.readAt]);

  const refreshAll = () => {
    if (effectiveScope === "all" || effectiveScope === LOCAL_HOST) void load(true);
    if (effectiveScope === "all") void readMachines(connectedHosts, true);
    else if (effectiveScope !== LOCAL_HOST) void readMachines([effectiveScope], true);
  };

  if (view.plans === null && (effectiveScope === "all" || effectiveScope === LOCAL_HOST)) {
    return view.fatal ? <p className="text-callout text-warning">{view.fatal}</p> : <PlansSkeleton />;
  }
  if (!displayed) {
    return <PlansSkeleton />;
  }

  const busy = loading || remoteLoading;
  const all = groupMergedPlans(displayed.entries.filter((entry) => entry.plan.status !== "notAsked"));
  const names = new Map(all.map(({ harness, plans }) => [harness, plans[0]?.plan.via ?? harness]));
  const items = usageLayout(raw, [...names.keys()]);
  const hiddenAccounts = normalizeHiddenAccounts(rawHiddenAccounts);
  const hiddenAccountSet = new Set(hiddenAccounts);
  const toggleAccount = (accountKey: string) =>
    saveHiddenAccounts((raw: unknown) => toggleHiddenAccount(normalizeHiddenAccounts(raw), accountKey));
  const accountControls = all.flatMap(({ harness, plans }) =>
    plans.map((entry) => {
      const key = usageAccountKey(entry.plan);
      const detail =
        entry.plan.asOf !== undefined
          ? `Last known · ${relativeAge(entry.plan.asOf)}`
          : entry.plan.plan || undefined;
      return {
        key,
        harness,
        name: accountDisplayName(entry.plan.name),
        detail,
        hidden: hiddenAccountSet.has(key),
      };
    }),
  );
  const hiddenHarnessCount = items.filter((item) => names.has(item.harness) && item.hidden).length;
  const hiddenAccountCount = accountControls.filter((account) => account.hidden).length;
  const groups = visibleUsageGroups(all, items)
    .map((group) => ({ ...group, plans: filterVisiblePlans(group.plans, hiddenAccountSet) }))
    .filter((group) => group.plans.length > 0);
  const hiddenSummary = [
    hiddenHarnessCount ? `${hiddenHarnessCount} ${hiddenHarnessCount === 1 ? "harness" : "harnesses"}` : null,
    hiddenAccountCount ? `${hiddenAccountCount} ${hiddenAccountCount === 1 ? "account" : "accounts"}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const hasPace = groups.some(({ harness, plans }) =>
    plans.some(
      (entry) =>
        entry.plan.status === "ok" &&
        visiblePlanWindows(harness, entry.plan.windows).some((w) => planPace(w) !== undefined),
    ),
  );

  const includesLocal = effectiveScope === "all" || effectiveScope === LOCAL_HOST;
  const refreshTooltip = displayed.readAt
    ? `Refresh · ${Date.now() - displayed.readAt < 60_000 ? "Read just now" : `Read ${relativeAge(displayed.readAt)}`}`
    : "Refresh";

  return (
    <>
      <SettingsHeaderActions>
        <Action size="sm" onClick={() => openSettingAt("statistics", "Totals")}>
          Tokens &amp; cost
        </Action>
        {all.length > 0 &&
          (editing ? (
            <Action size="sm" onClick={() => setEditing(false)}>
              Done
            </Action>
          ) : (
            <IconAction
              label="Customize"
              tooltip={hiddenSummary ? `Customize (${hiddenSummary} hidden)` : "Customize"}
              aria-expanded={editing}
              className="relative"
              onClick={() => setEditing(true)}
            >
              <SlidersHorizontal size={14} />
              {hiddenSummary && (
                <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-accent" />
              )}
            </IconAction>
          ))}
        <IconAction
          label="Refresh"
          tooltip={refreshTooltip}
          onClick={refreshAll}
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? <Spinner size={14} /> : <RefreshCw size={14} />}
        </IconAction>
      </SettingsHeaderActions>
      <SettingsTitleMeta>
        {hasConnected && (
          <Select
            label="Machines"
            value={effectiveScope}
            options={[
              { value: "all", label: "All machines" },
              { value: LOCAL_HOST, label: "This computer" },
              ...connectedHosts.map((host) => ({ value: host, label: machineNames[host] ?? host })),
            ]}
            onChange={setScope}
          />
        )}
        {hasPace && (
          <Tooltip label="The mark shows how much would be left at an even pace.">
            <span className="inline-flex items-center gap-1.5 text-caption text-fg-muted">
              <span aria-hidden className="h-3.5 w-1 rounded-full bg-fg" />
              Even pace
            </span>
          </Tooltip>
        )}
      </SettingsTitleMeta>
      {all.length > 0 && (
        <Fold open={editing}>
          <UsageControls
            items={items}
            names={names}
            accounts={accountControls}
            save={save}
            onToggleAccount={toggleAccount}
            onAddAccount={() => openSettings("agents")}
            onRestoreDefaults={() => {
              save([]);
              saveHiddenAccounts([]);
            }}
          />
        </Fold>
      )}
      {groups.length > 0 ? (
        <div className="mb-6 flex flex-col gap-6">
          {groups.map(({ harness, plans, label }) => (
            <ProviderLimits
              key={harness}
              label={label}
              harness={harness}
              plans={plans}
              refresh={refreshAll}
              readAt={view.readAt}
              showProvenance={displayed.showProvenance}
              onHideAccount={toggleAccount}
            />
          ))}
        </div>
      ) : all.length ? (
        <Group>
          <Row
            title="All usage cards are hidden"
            subtitle="Choose which harnesses and accounts to show in Customize."
          >
            <Action
              size="sm"
              onClick={() => {
                save(items.map((item) => ({ ...item, hidden: false })));
                saveHiddenAccounts([]);
              }}
            >
              Show all
            </Action>
          </Row>
        </Group>
      ) : (
        <Group>
          <Row
            title="No plans to display"
            subtitle={
              effectiveScope === "all" || effectiveScope === LOCAL_HOST
                ? "Sign in to a harness on this computer to see its plan usage here."
                : `No subscriptions were reported on ${machineNames[effectiveScope] ?? effectiveScope}.`
            }
          />
        </Group>
      )}
      {includesLocal && view.note && (
        <p className="text-caption text-warning">Could not refresh: {view.note}</p>
      )}
    </>
  );
}

export function ProviderLimits({
  label,
  harness,
  plans,
  showProvenance,
  readAt,
  refresh,
  onHideAccount,
}: {
  label?: string;
  readAt?: number | null;
  refresh?: () => void;
  harness: string;
  plans: MergedUsagePlan[];
  showProvenance: boolean;
  onHideAccount?: (accountKey: string) => void;
}) {
  const name = plans[0]?.plan.via ?? harness;
  const heading = label || name;
  const color = harnessMeterColor(harness, name);
  const visiblePlans = plans.filter((entry) => entry.plan.status !== "notAsked");
  if (!visiblePlans.length) return null;

  return (
    <section aria-label={heading} className="flex flex-col gap-2">
      <h3 className="flex items-center gap-2 px-1 text-callout font-semibold text-fg wrap-anywhere">
        <HarnessIcon id={harness} name={name} size={16} />
        {heading}
      </h3>
      <div className="divide-y divide-separator overflow-hidden rounded-xl bg-surface">
        {visiblePlans.map((entry) => {
          const p = entry.plan;
          const displayName = accountDisplayName(p.name);
          const accountKey = usageAccountKey(p);
          const where = entry.winnerHost === LOCAL_HOST ? "on this computer" : `on ${entry.winnerMachine}`;
          const provenance = showProvenance ? planProvenance(entry) : null;
          const remoteProvenance =
            provenance && (entry.winnerHost !== LOCAL_HOST || provenance.label.startsWith("via "))
              ? provenance
              : null;
          const showAccountName =
            visiblePlans.length > 1 || (displayName !== heading && displayName !== "Model quotas");

          if (p.status !== "ok" || !p.windows.length) {
            const title =
              p.status === "signedOut"
                ? `Not signed in to ${p.via ?? displayName}`
                : p.status === "notInstalled"
                  ? `${p.via ?? displayName} not found`
                  : p.status === "ok"
                    ? "No usage limits reported"
                    : failureText(p).title;
            const subtitle =
              p.error ??
              failureText(p).subtitle ??
              (p.status === "signedOut"
                ? `Sign in with ${p.via ?? displayName} ${where} to see this plan here.`
                : p.status === "notInstalled"
                  ? `Install ${p.via ?? displayName} ${where} and sign in to see this plan here.`
                  : `Select Refresh to check again ${where}.`);
            return (
              <div key={entry.key} className="group/account flex items-start justify-between gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  {showAccountName && (
                    <div className="mb-1 flex flex-wrap items-center gap-2">
                      <h4 className="text-callout font-medium text-fg wrap-anywhere">{displayName}</h4>
                      {remoteProvenance && (
                        <Tooltip label={remoteProvenance.detail}>
                          <span className="text-caption text-fg-faint">{remoteProvenance.label}</span>
                        </Tooltip>
                      )}
                    </div>
                  )}
                  <p className="text-callout text-fg">{title}</p>
                  <p className="mt-0.5 text-caption text-fg-muted">{subtitle}</p>
                </div>
                {onHideAccount && (
                  <IconAction
                    quiet
                    label={`Hide ${displayName} from Usage`}
                    className="opacity-0 transition-opacity group-hover/account:opacity-100 focus-visible:opacity-100"
                    onClick={() => onHideAccount(accountKey)}
                  >
                    <EyeOff size={14} />
                  </IconAction>
                )}
              </div>
            );
          }

          const windows = visiblePlanWindows(harness, p.windows);
          const showReset =
            !!refresh &&
            entry.winnerHost === LOCAL_HOST &&
            p.asOf === undefined &&
            !!p.fingerprint &&
            (p.id === "codex" ||
              p.id.startsWith("codex:") ||
              p.id === "claude" ||
              p.id.startsWith("claude:"));
          const hasHeader =
            showAccountName || !!p.plan || !!remoteProvenance || showReset || p.asOf !== undefined;

          return (
            <article key={entry.key} className="@container group/account px-4 py-3">
              {hasHeader && (
                <header className="mb-3 flex flex-wrap items-center gap-2">
                  {showAccountName && (
                    <h4 className="text-callout font-medium text-fg wrap-anywhere">{displayName}</h4>
                  )}
                  {p.plan && (
                    <span className="rounded bg-fill-subtle px-1.5 py-0.5 text-caption font-medium text-fg-muted">
                      {p.plan}
                    </span>
                  )}
                  {remoteProvenance && (
                    <Tooltip label={remoteProvenance.detail}>
                      <span className="text-caption text-fg-faint">{remoteProvenance.label}</span>
                    </Tooltip>
                  )}
                  {showReset && p.fingerprint && refresh && (
                    <UsageReset
                      key={p.fingerprint}
                      id={p.id}
                      fingerprint={p.fingerprint}
                      name={displayName}
                      readAt={readAt}
                      refresh={refresh}
                    />
                  )}
                  <div className="ml-auto flex items-center gap-1.5">
                    {p.asOf !== undefined && (
                      <Tooltip label={`Run a Claude Code thread with this login ${where} to refresh usage.`}>
                        <span className="text-caption text-fg-faint">Last known · {relativeAge(p.asOf)}</span>
                      </Tooltip>
                    )}
                    {onHideAccount && (
                      <IconAction
                        quiet
                        label={`Hide ${displayName} from Usage`}
                        className="opacity-0 transition-opacity group-hover/account:opacity-100 focus-visible:opacity-100"
                        onClick={() => onHideAccount(accountKey)}
                      >
                        <EyeOff size={14} />
                      </IconAction>
                    )}
                  </div>
                </header>
              )}
              <div className="flex flex-col gap-3">
                {windows.map((w, index) => (
                  <LimitRow
                    key={index}
                    account={displayName}
                    context={[p.plan, provenance?.detail].filter(Boolean).join(" · ")}
                    w={w}
                    color={color}
                    standalone={!hasHeader}
                  />
                ))}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function LimitRow({
  account,
  context,
  w,
  color,
  standalone,
}: {
  account: string;
  context: string;
  w: UsageWindow;
  color: string;
  standalone?: boolean;
}) {
  const label = w.label || windowTitle(w);
  const left = leftPercent(w);
  const pace = planPace(w);
  const reset = resetLabel(w);
  const forecast = pace && paceLabel(pace);
  const detail = [
    account,
    context,
    label,
    `${left}% left`,
    reset,
    forecast,
    pace && "The mark shows how much would be left at an even pace.",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span
          className={
            standalone
              ? "text-callout font-medium text-fg wrap-anywhere"
              : "text-callout text-fg wrap-anywhere"
          }
        >
          {label}
        </span>
        <span className="text-caption text-fg-muted first-letter:uppercase">
          {reset ?? "Reset time unavailable"}
        </span>
        <div className="ml-auto flex items-baseline gap-1">
          <span
            className={
              left < 20
                ? "text-callout font-semibold text-warning tabular"
                : "text-callout font-semibold tabular"
            }
          >
            {left}%
          </span>
          <span className="inline-flex items-center gap-1.5 text-caption text-fg-muted">
            left
            {pace && (
              <Tooltip label={paceLabel(pace)}>
                <span>
                  {pace.kind === "runsOut" ? (
                    <ArrowUpRight size={13} className="text-warning" />
                  ) : (
                    <Gauge size={13} className="text-fg-faint" />
                  )}
                </span>
              </Tooltip>
            )}
          </span>
        </div>
      </div>
      <Tooltip label={detail}>
        <div
          role="meter"
          aria-label={[account, label, "left"].join(" ")}
          aria-valuenow={left}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuetext={detail}
          tabIndex={context || pace ? 0 : undefined}
          className="relative h-4 rounded-full bg-fill-strong"
        >
          {pace ? (
            <>
              <span
                aria-hidden
                data-pace-spend
                className={
                  pace.kind === "runsOut"
                    ? "absolute inset-y-0 left-0 rounded-full bg-warning/45"
                    : "absolute inset-y-0 left-0 rounded-full opacity-35"
                }
                style={
                  pace.kind === "runsOut"
                    ? { width: `${left}%` }
                    : { backgroundColor: color, width: `${left}%` }
                }
              />
              {pace.kind === "atReset" && (
                <span
                  aria-hidden
                  data-pace-end
                  className="absolute inset-y-0 left-0 rounded-full opacity-90"
                  style={{
                    backgroundColor: color,
                    width: `max(3px, ${Math.min(left, Math.max(0, 100 - pace.percent))}%)`,
                  }}
                />
              )}
            </>
          ) : (
            <span
              aria-hidden
              className="absolute inset-y-0 left-0 rounded-full opacity-85"
              style={{ backgroundColor: color, width: `${left}%` }}
            />
          )}
          <span
            aria-hidden
            className="absolute inset-0 rounded-full opacity-15"
            style={{
              backgroundImage: "radial-gradient(circle, currentColor 0.8px, transparent 1px)",
              backgroundSize: "5px 5px",
              clipPath: `inset(0 0 0 ${left}%)`,
            }}
          />
          {pace && (
            <span
              aria-hidden
              className="absolute inset-y-0 w-1 -translate-x-1/2 rounded-full bg-fg"
              style={{
                left: `${pace.evenLeft}%`,
              }}
            />
          )}
        </div>
      </Tooltip>
    </div>
  );
}

function PlansSkeleton() {
  return (
    <div role="status" aria-label="Loading" className="space-y-8">
      {[0, 1].map((card) => (
        <div key={card} className="space-y-3">
          <Skeleton className="h-5 w-48" />
          {[0, 1].map((row) => (
            <div
              key={row}
              className="grid items-center gap-6 rounded-xl bg-surface p-4 @min-[34rem]:grid-cols-[11rem_minmax(0,1fr)]"
            >
              <Skeleton className="h-14 w-24" />
              <Skeleton className="h-8 rounded-full" />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
