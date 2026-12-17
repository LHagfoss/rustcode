// RustCode extension answers the app reads besides the session: subagents
// (`_rustcode/agents`), pull requests (`_rustcode/pulls*`) and plan usage
// limits (`_rustcode/usage/limits`). Ported from RustCodeKit (Subagents.swift,
// PullRequests.swift, PlanUsage.swift).

import { arr, bool, type Json, num, obj, str } from "./jsonrpc";

// ---------------------------------------------------------------- subagents

export type AgentStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "interrupted"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

export interface SubagentInfo {
  id: number;
  name: string;
  task: string;
  model?: string;
  agentType: string;
  status: AgentStatus;
  activeTurn: boolean;
  parentId?: number;
  depth: number;
  writeAccess: boolean;
  startedAt?: number;
  finishedAt?: number;
  lastActivity?: number;
  completion?: string;
  toolCalls: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  verificationCommand?: string;
  workspaceMode?: string;
  workspacePath?: string;
}

const STATUSES: AgentStatus[] = [
  "queued",
  "running",
  "cancelling",
  "interrupted",
  "completed",
  "failed",
  "cancelled",
];

export function parseAgent(value: Json | undefined): SubagentInfo | null {
  const o = obj(value);
  const id = num(o?.id);
  const name = str(o?.name);
  if (!o || id === undefined || !name) return null;
  const status = str(o.status) as AgentStatus | undefined;
  return {
    id,
    name,
    task: str(o.task) ?? "",
    model: str(o.model),
    agentType: str(o.agentType) ?? "default",
    status: status && STATUSES.includes(status) ? status : "unknown",
    activeTurn: bool(o.activeTurn) ?? false,
    parentId: num(o.parentId),
    depth: num(o.depth) ?? 1,
    writeAccess: bool(o.writeAccess) ?? false,
    startedAt: num(o.startedAtMs),
    finishedAt: num(o.finishedAtMs),
    lastActivity: num(o.lastActivityMs),
    completion: str(o.completion),
    toolCalls: num(o.toolCalls) ?? 0,
    requests: num(o.requests) ?? 0,
    inputTokens: num(o.inputTokens) ?? 0,
    outputTokens: num(o.outputTokens) ?? 0,
    cachedInputTokens: num(o.cachedInputTokens) ?? 0,
    verificationCommand: str(o.verificationCommand) || undefined,
    workspaceMode: str(o.workspaceMode),
    workspacePath: str(o.workspacePath),
  };
}

export function parseAgentList(result: Json | undefined): SubagentInfo[] {
  return arr(obj(result)?.agents).flatMap((a) => {
    const agent = parseAgent(a);
    return agent ? [agent] : [];
  });
}

export const agentActive = (a: SubagentInfo) =>
  a.activeTurn || a.status === "queued" || a.status === "running" || a.status === "cancelling";

/** The child a `spawn_agent` result names: its JSON receipt, or the older `subagent 3 started` line. */
export function spawnedAgentId(output: string | undefined): number | undefined {
  if (!output) return undefined;
  const m =
    /^\s*(?:spawn_agent:\s*)?\{[^}]*"agent_id"\s*:\s*(\d+)/.exec(output) ??
    /^\s*(?:spawn_agent:\s*)?subagent (\d+) started/.exec(output);
  return m ? Number(m[1]) : undefined;
}

/** How long the child ran, or has run so far, as `1m 05s`. */
export function agentElapsed(a: SubagentInfo, now = Date.now()): string | undefined {
  if (!a.startedAt) return undefined;
  const s = Math.max(0, Math.floor(((a.finishedAt ?? now) - a.startedAt) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------- pull requests

export interface PullChecks {
  passed: number;
  failed: number;
  pending: number;
  skipped: number;
}

export interface PullRequest {
  number: number;
  title: string;
  author: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  review?: string;
  checks: PullChecks;
  headRef: string;
  baseRef: string;
  headSha: string;
  updatedAt?: number;
  url?: string;
  additions: number;
  deletions: number;
  changedFiles: number;
}

export interface PullDetail extends PullRequest {
  body: string;
  checkRuns: { name: string; status: string; url?: string }[];
  files: { path: string; additions: number; deletions: number }[];
  activity: { author: string; kind: string; at?: number; body: string; url?: string }[];
  /** Review comments on lines of the diff; empty from an engine that does not read them. */
  reviewComments: PullLineComment[];
  /** Why the line comments could not be read, when they could not. */
  reviewCommentsError?: string;
  /** The conversations the line comments make, with their resolved state; empty when unread. */
  reviewThreads: PullReviewThread[];
}

/** One review conversation, named by its first comment's id. */
export interface PullReviewThread {
  /** The provider's id, which a reply or a resolve names. */
  id: string;
  resolved: boolean;
  outdated: boolean;
  rootComment: number;
}

/** One review comment on a line of the diff. */
export interface PullLineComment {
  id: number;
  author: string;
  path: string;
  /** Its line now, or where it was when `outdated`. */
  line?: number;
  startLine?: number;
  /** The line it was left on is no longer in the diff. */
  outdated: boolean;
  at?: number;
  body: string;
  url?: string;
  replyTo?: number;
  /** `RIGHT` for the pull request's version of the line, `LEFT` for the base's. */
  side?: "LEFT" | "RIGHT";
}

export interface PullError {
  code: string;
  message: string;
}

/** A delegate's pull request and its checks (`_rustcode/pulls/state`). */
export interface DelegatePull {
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  merged: boolean;
  draft: boolean;
  url?: string;
  branch: string;
  /** The commit the pull request is at; cleanup proves the worktree's commits are part of it. */
  headSha: string;
  /** `none` when the pull request has no checks at all. */
  ci: "none" | "passing" | "pending" | "failing";
  /** The checks that failed, by name. */
  failing: string[];
  pending: number;
  passed: number;
}

const CI_STATES = new Set(["none", "passing", "pending", "failing"]);

/** The answer to `_rustcode/pulls/state`: the branch and its pull request, or neither. */
export function parsePullState(result: Json | undefined): {
  branch?: string;
  pull?: DelegatePull;
  error?: PullError;
} {
  const root = obj(result);
  const error = parsePullError(root);
  if (error) return { error };
  const p = obj(root?.pull);
  const number = num(p?.number);
  const ci = str(p?.ci);
  return {
    branch: str(root?.branch),
    ...(p && number !== undefined
      ? {
          pull: {
            number,
            title: str(p.title) ?? "",
            state: p.state === "closed" || p.state === "merged" ? p.state : "open",
            merged: bool(p.merged) ?? p.state === "merged",
            draft: bool(p.draft) ?? false,
            url: str(p.url),
            branch: str(p.branch) ?? "",
            headSha: str(p.headSha) ?? "",
            ci: (ci && CI_STATES.has(ci) ? ci : "none") as DelegatePull["ci"],
            failing: arr(p.failing).flatMap((name) => (typeof name === "string" ? [name] : [])),
            pending: num(p.pending) ?? 0,
            passed: num(p.passed) ?? 0,
          },
        }
      : {}),
  };
}

/** What `_rustcode/pulls/merge` did: merged, or why it stopped. */
export interface MergeOutcome {
  number: number;
  state: "merged" | "failing" | "closed" | "no_checks" | "pending" | "failed";
  merged: boolean;
  failing: string[];
  url?: string;
  waitedSecs: number;
  message: string;
  /** The thread's link to this pull request told it about the merge first. */
  announced: boolean;
}

export function parseMergeOutcome(result: Json | undefined): MergeOutcome | null {
  const m = obj(obj(result)?.merge);
  const number = num(m?.number);
  if (!m || number === undefined) return null;
  const state = str(m.state);
  return {
    number,
    state:
      state === "merged" ||
      state === "failing" ||
      state === "closed" ||
      state === "no_checks" ||
      state === "pending"
        ? state
        : "failed",
    merged: bool(m.merged) ?? false,
    failing: arr(m.failing).flatMap((name) => (typeof name === "string" ? [name] : [])),
    url: str(m.url),
    waitedSecs: num(m.waitedSecs) ?? 0,
    message: str(m.message) ?? "",
    announced: bool(obj(result)?.announced) ?? false,
  };
}

/** What `_rustcode/worktrees/cleanup` removed, or why it refused (`error.data.reason`). */
export function cleanupRefusal(data: Json | undefined): string | undefined {
  const reason = str(obj(data)?.reason);
  return reason || undefined;
}

export function parsePull(value: Json | undefined): PullRequest | null {
  const o = obj(value);
  const number = num(o?.number);
  if (!o || number === undefined) return null;
  const state = str(o.state);
  const c = obj(o.checks);
  // The wire carries an ISO timestamp; a copy saved on the device carries the
  // parsed number (`state/pullQueries.ts`), so both read here.
  const updated = num(o.updatedAt) ?? Date.parse(str(o.updatedAt) ?? "");
  return {
    number,
    title: str(o.title) ?? "",
    author: str(o.author) ?? "",
    state: state === "closed" || state === "merged" ? state : "open",
    draft: bool(o.draft) ?? false,
    review: str(o.review),
    checks: {
      passed: num(c?.passed) ?? 0,
      failed: num(c?.failed) ?? 0,
      pending: num(c?.pending) ?? 0,
      skipped: num(c?.skipped) ?? 0,
    },
    headRef: str(o.headRef) ?? "",
    baseRef: str(o.baseRef) ?? "",
    headSha: str(o.headSha) ?? "",
    updatedAt: Number.isFinite(updated) ? updated : undefined,
    url: str(o.url),
    additions: num(o.additions) ?? 0,
    deletions: num(o.deletions) ?? 0,
    changedFiles: num(o.changedFiles) ?? 0,
  };
}

export function parsePullError(result: Json | undefined): PullError | null {
  const e = obj(obj(result)?.error);
  const code = str(e?.code);
  return code ? { code, message: str(e?.message) ?? "" } : null;
}

export function parsePullList(result: Json | undefined): { pulls: PullRequest[]; hasMore: boolean } {
  const list = obj(obj(result)?.list);
  return {
    pulls: arr(list?.pulls).flatMap((p) => {
      const pull = parsePull(p);
      return pull ? [pull] : [];
    }),
    hasMore: bool(list?.hasMore) ?? false,
  };
}

export function parsePullDetail(result: Json | undefined): PullDetail | null {
  const p = obj(obj(result)?.pull);
  const pull = parsePull(p);
  if (!pull || !p) return null;
  return {
    ...pull,
    body: str(p.body) ?? "",
    checkRuns: arr(p.checkRuns).map((c) => ({
      name: str(obj(c)?.name) ?? "",
      status: str(obj(c)?.status) ?? "pending",
      url: str(obj(c)?.url),
    })),
    files: arr(p.files).map((f) => ({
      path: str(obj(f)?.path) ?? "",
      additions: num(obj(f)?.additions) ?? 0,
      deletions: num(obj(f)?.deletions) ?? 0,
    })),
    activity: arr(p.activity).map((a) => ({
      author: str(obj(a)?.author) ?? "",
      kind: str(obj(a)?.kind) ?? "",
      at: timeOf(obj(a)?.at),
      body: str(obj(a)?.body) ?? "",
      url: str(obj(a)?.url),
    })),
    reviewComments: arr(p.reviewComments).flatMap((c) => {
      const o = obj(c);
      const id = num(o?.id);
      if (!o || id === undefined) return [];
      return [
        {
          id,
          author: str(o.author) ?? "",
          path: str(o.path) ?? "",
          line: num(o.line),
          startLine: num(o.startLine),
          outdated: bool(o.outdated) ?? false,
          at: timeOf(o.at),
          body: str(o.body) ?? "",
          url: str(o.url),
          replyTo: num(o.replyTo),
          ...(o.side === "LEFT" || o.side === "RIGHT" ? { side: o.side } : {}),
        },
      ];
    }),
    reviewCommentsError: str(p.reviewCommentsError),
    reviewThreads: arr(p.reviewThreads).flatMap((t) => {
      const o = obj(t);
      const rootComment = num(o?.rootComment);
      if (!o || rootComment === undefined) return [];
      return [
        {
          id: str(o.id) ?? "",
          resolved: bool(o.resolved) ?? false,
          outdated: bool(o.outdated) ?? false,
          rootComment,
        },
      ];
    }),
  };
}

/** A saved copy carries the parsed number, the wire an ISO timestamp. */
function timeOf(value: Json | undefined): number | undefined {
  const at = num(value) ?? Date.parse(str(value) ?? "");
  return Number.isFinite(at) ? at : undefined;
}

/** `owner/name` from a pull request's GitHub URL. */
export function repositoryOf(url: string | undefined): string | undefined {
  const m = url ? /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(url) : null;
  return m?.[1];
}

export function pullErrorTitle(code: string): string {
  switch (code) {
    case "gh_missing":
      return "The GitHub CLI is not installed";
    case "not_connected":
      return "GitHub is not connected";
    case "not_a_repository":
      return "This folder has no GitHub repository";
    case "folder_missing":
      return "This folder no longer exists";
    case "no_provider":
      return "No pull request provider for this remote";
    case "timed_out":
      return "GitHub did not answer in time";
    default:
      return "Pull requests could not be read";
  }
}

// ---------------------------------------------------------------- plan usage

export interface UsageWindow {
  usedPercent: number;
  minutes?: number;
  resetsAt?: number;
  /**
   * The provider's own name for the window (`5-hour`, `Weekly · Opus`), kept
   * from a plans answer so an agent reading `list_harnesses` can name it. A
   * thread's own limits answer has lengths only.
   */
  label?: string;
}

export interface PlanUsage {
  source: string;
  windows: UsageWindow[];
  /** When the client last got these numbers (ms). */
  fetchedAt?: number;
  /** The last refresh failed; these are the numbers from before it. */
  stale?: boolean;
}

export function parsePlanUsage(result: Json | undefined): PlanUsage | null {
  const o = obj(result);
  if (!o) return null;
  const windows = (["primary", "secondary"] as const).flatMap((key) => {
    const w = obj(o[key]);
    const used = num(w?.usedPercent);
    if (used === undefined) return [];
    const resets = num(w?.resetsAt);
    return [
      { usedPercent: used, minutes: num(w?.windowMinutes), resetsAt: resets ? resets * 1000 : undefined },
    ];
  });
  return windows.length ? { source: str(o.source) ?? "provider", windows } : null;
}

/**
 * One subscription in `_rustcode/usage/plans` (Settings › Usage): a harness
 * this machine is signed in to, with its windows when they could be read.
 */
export type PlanStatus = "ok" | "signedOut" | "notInstalled" | "unavailable" | "notAsked";

/**
 * Why a plan could not be read, as the engine names it (`_rustcode/usage/plans`
 * `reason`). It decides what the app does next:
 *
 * - `expired` and `refused` are fixed in the CLI itself (Claude Code renews a
 *   lapsed access token when it runs, and the user signs in again after a
 *   refusal), so the background read keeps asking and Settings › Usage offers a
 *   forced Refresh. Only a login with nothing recorded behind it gets here: the
 *   numbers RustCode read for it last are drawn `asOf` instead.
 * - `forbidden` is Anthropic refusing this sign-in access to the usage endpoint:
 *   renewing it does not change that, so it is not retried on its own.
 * - `denied` is a macOS Keychain prompt the user declined: asking again on every
 *   poll would just prompt again, so only an explicit look retries it.
 * - `transient` is no answer or an unreadable one, which the next poll tries again.
 */
export type PlanFailure = "expired" | "refused" | "forbidden" | "denied" | "transient";

export interface UsagePlan {
  /** The subscription's own id (`claude`, `codex`); see `planHarness`. */
  id: string;
  name: string;
  /** The CLI it was read from ("Claude Code"). */
  via?: string;
  /** The harness it belongs to; names an account's row apart from the default one. */
  harness?: string;
  /** The named account it was read from, null or absent for the default login. */
  account?: string | null;
  status: PlanStatus;
  /** The tier the provider named ("max"). */
  plan?: string;
  /**
   * Short opaque hash of the provider's stable account identifier (zero PII),
   * used to recognize the same subscription across paired machines.
   */
  fingerprint?: string;
  error?: string;
  /** Why an `unavailable` row has no numbers; absent from engines before this. */
  reason?: PlanFailure;
  /**
   * When the numbers were read, in ms, when they are the last ones RustCode
   * recorded for this login rather than a read now: its stored access token
   * lapsed, so they are drawn "as of" then.
   */
  asOf?: number;
  /**
   * The numbers are the last good read, answered at once while a new one runs
   * on the engine (Antigravity), so the page asks again shortly for them.
   */
  refreshing?: boolean;
  windows: (UsageWindow & { label: string })[];
}

/** The harness a plan belongs to: a subscription's id is not always the harness id. */
const PLAN_HARNESS: Record<string, string> = { claude: "claude-code" };

export function planHarness(id: string): string {
  return PLAN_HARNESS[id] ?? id;
}

/** The harness a plan row belongs to: the engine names it, older ones only by id. */
export function planOf(p: UsagePlan): string {
  return p.harness ?? planHarness(p.id);
}

/**
 * The cache key of a plan row: the harness for its default login, and the
 * account's id for a named one, so two accounts never share numbers.
 */
export function planKey(p: UsagePlan): string {
  return p.account ? `${planOf(p)}#${p.account}` : planOf(p);
}

/** The cache key of a harness's login, with the account when the thread uses one. */
export function harnessPlanKey(harness: string, account?: string | null): string {
  return account ? `${harness}#${account}` : harness;
}

export function parsePlans(result: Json | undefined): UsagePlan[] {
  return arr(obj(result)?.plans).flatMap((p) => {
    const o = obj(p);
    const id = str(o?.id);
    const status = str(o?.status);
    if (!o || !id || !status) return [];
    const windows = arr(o.windows).flatMap((w) => {
      const x = obj(w);
      const used = num(x?.usedPercent);
      if (used === undefined) return [];
      const resets = num(x?.resetsAt);
      return [
        {
          label: str(x?.label) ?? "Usage",
          usedPercent: used,
          minutes: num(x?.windowMinutes),
          resetsAt: resets ? resets * 1000 : undefined,
        },
      ];
    });
    // Numbers the engine recorded before the login's access token lapsed say
    // when they were read, so the row can say "as of" then.
    const read = num(o.asOf);
    return [
      {
        id,
        name: str(o.name) ?? id,
        via: str(o.via),
        harness: str(o.harness),
        account: str(o.account),
        status: status as PlanStatus,
        plan: str(o.plan),
        fingerprint: str(o.fingerprint),
        error: str(o.error),
        reason: planFailure(o.reason),
        asOf: read ? read * 1000 : undefined,
        ...(o.refreshing === true ? { refreshing: true } : {}),
        windows,
      },
    ];
  });
}

/** The engine's failure reason, when this app knows it. */
const PLAN_FAILURES: readonly PlanFailure[] = ["expired", "refused", "forbidden", "denied", "transient"];

function planFailure(value: unknown): PlanFailure | undefined {
  const reason = str(value);
  return PLAN_FAILURES.find((known) => known === reason);
}

export function windowTitle(w: UsageWindow): string {
  const m = w.minutes;
  if (m === undefined) return "Usage";
  if (m === 10080) return "Weekly";
  if (m % 1440 === 0) return `${m / 1440}-day`;
  if (m % 60 === 0) return `${m / 60}-hour`;
  return `${m}-minute`;
}

export const leftPercent = (w: UsageWindow) => Math.max(0, Math.min(100, Math.round(100 - w.usedPercent)));

/** The shortest window, which limits work in the moment. */
export function shownWindow(usage: PlanUsage): UsageWindow | undefined {
  return [...usage.windows].sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity))[0];
}

/** "resets in 2 h 14 min", or the clock time when it is more than a day away. */
export function resetLabel(w: UsageWindow, now = Date.now()): string | undefined {
  if (!w.resetsAt) return undefined;
  const ms = w.resetsAt - now;
  if (ms <= 0) return "resetting now";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `resets in ${minutes} min`;
  if (minutes < 24 * 60) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return `resets in ${h} h${m ? ` ${m} min` : ""}`;
  }
  const day = new Date(w.resetsAt).toLocaleString(undefined, {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  return `resets ${day}`;
}

/** How often an idle app asks for fresh plan usage. */
export const PLAN_REFRESH_MS = 5 * 60_000;

/**
 * When to ask again: on the regular interval, or a few seconds after the
 * soonest window resets if that comes first, and never sooner than 5 s.
 */
export function nextPlanRefresh(plan: PlanUsage | null | undefined, now = Date.now()): number {
  const resets = (plan?.windows ?? []).flatMap((w) => (w.resetsAt && w.resetsAt > now ? [w.resetsAt] : []));
  const afterReset = resets.length ? Math.min(...resets) + 5_000 - now : Infinity;
  return Math.max(5_000, Math.min(PLAN_REFRESH_MS, afterReset));
}

// ---------------------------------------------------------------- recorded usage

/** Tokens one row holds. A count a harness did not report is absent, never 0. */
export interface UsageCounts {
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
}

/** A group's tokens, the USD a harness reported, and how many turns reported nothing. */
export interface UsageTotals extends UsageCounts {
  totalTurnMs?: number;
  timedTurns?: number;
  /** The USD a harness reported. Never a price RustCode computed. */
  cost?: number;
  /** Input tokens read fresh: `input` without the cached part some harnesses count in it. */
  fresh?: number;
  /** Every turn's cost, reported or worked out, and its parts by where they came from. */
  bestCost?: number;
  reportedCost?: number;
  rebuiltCost?: number;
  estimatedCost?: number;
  roughCost?: number;
  /** Turns with no cost at all. Absent from an engine that does not work costs out. */
  turnsWithoutBestCost?: number;
  turns: number;
  /** Turns with neither input nor output reported (the older, narrower count). */
  turnsWithoutTokens: number;
  /** Turns missing at least one of the four token counts. */
  turnsWithoutAnyTokens: number;
  turnsWithoutInputTokens: number;
  turnsWithoutOutputTokens: number;
  turnsWithoutCachedTokens: number;
  turnsWithoutCacheWriteTokens: number;
  turnsWithoutCost: number;
}

/** One row of `_rustcode/data/usage`, with the key its `group_by` chose. */
export interface UsageRow extends UsageTotals {
  groupLabel?: string;
  sourceHost?: string;
  harness: string;
  model?: string;
  effort?: string;
  /**
   * A thread row's turns, when every one of them ran the same harness and
   * model: the pair this row can be priced with. Absent when they disagree,
   * because one model's rate and one harness's cache convention would then be
   * applied to turns that did not use them.
   */
  modelHarness?: string;
  thread?: string;
  title?: string;
  project?: string;
  day?: string;
  /** The thread that started this one (`threads.parent_id`). */
  parentId?: string;
  /** A parent known only by title, for a thread an older release started. */
  parentTitle?: string;
  /** The wall time of the group's longest turn; absent from an older engine. */
  longestTurnMs?: number;
  apiEquivalent?: number;
  apiPricedTurns?: number;
  apiCounterGaps?: number;
}

export interface UsageReport {
  received?: { host: string; at: number | null }[];
  groupBy: string;
  rows: UsageRow[];
  totals: UsageTotals;
  /** The answer stopped at the store's row cap, so its totals cover only what it returned. */
  truncated: boolean;
  /**
   * Thread rows carry their parent from the store, so the app need not join
   * them to a session list that may be capped or newer.
   */
  parentsReported: boolean;
  /**
   * Which machines a fleet read added up, and each one it did not, with the
   * reason (`state/fleetUsage.ts`). Absent for one store's own answer.
   */
  coverage?: FleetCoverage;
  priceCatalogs?: { host: string; source: string; asOf: string }[];
}

/** The machines a figure covers, and each machine it could not read. */
export interface FleetCoverage {
  covered: string[];
  missing: { host: string; reason: string }[];
}

function parseCounts(o: { [key: string]: Json } | undefined): UsageCounts {
  return {
    input: num(o?.input_tokens),
    output: num(o?.output_tokens),
    cached: num(o?.cached_tokens),
    cacheWrite: num(o?.cache_write_tokens),
  };
}

function parseTotals(o: { [key: string]: Json } | undefined): UsageTotals {
  return {
    ...parseCounts(o),
    cost: num(o?.cost_usd),
    fresh: num(o?.uncached_input_tokens),
    bestCost: num(o?.best_cost_usd),
    reportedCost: num(o?.reported_cost_usd),
    rebuiltCost: num(o?.rebuilt_cost_usd),
    estimatedCost: num(o?.estimated_cost_usd),
    roughCost: num(o?.rough_cost_usd),
    turnsWithoutBestCost: num(o?.turns_without_best_cost),
    totalTurnMs: num(o?.total_turn_ms),
    timedTurns: num(o?.timed_turns),
    turns: num(o?.turns) ?? 0,
    turnsWithoutTokens: num(o?.turns_without_tokens) ?? 0,
    turnsWithoutAnyTokens: num(o?.turns_without_any_tokens) ?? 0,
    turnsWithoutInputTokens: num(o?.turns_without_input_tokens) ?? 0,
    turnsWithoutOutputTokens: num(o?.turns_without_output_tokens) ?? 0,
    turnsWithoutCachedTokens: num(o?.turns_without_cached_tokens) ?? 0,
    turnsWithoutCacheWriteTokens: num(o?.turns_without_cache_write_tokens) ?? 0,
    turnsWithoutCost: num(o?.turns_without_cost) ?? 0,
  };
}

/**
 * `_rustcode/data/usage` (`engine/src/acp/data.rs`). The engine groups by one
 * key at a time; a null token or cost stays absent so the page can say so.
 */
export function parseUsageReport(result: Json | undefined): UsageReport {
  const root = obj(result);
  const raw = arr(root?.rows);
  const tokens = obj(root?.tokens);
  const group = str(root?.group_by) ?? "";
  const breakdown = ["project", "account", "machine"].includes(group);
  const tokenKey = (row: NonNullable<ReturnType<typeof obj>>) =>
    breakdown
      ? (str(row[group]) ?? "")
      : JSON.stringify([str(row.harness) ?? "unknown", str(row.model) || "", str(row.effort) || ""]);
  const byGroup = new Map(
    arr(tokens?.rows).flatMap((entry) => {
      const row = obj(entry);
      if (!row) return [];
      const key = tokenKey(row);
      const unknown = obj(row.unknown);
      const gaps = ["uncached_input", "cached_read", "cache_write", "output"];
      return [
        [
          key,
          {
            apiEquivalent: num(row.estimated_api_equivalent_usd),
            apiPricedTurns: num(row.priced_turns),
            apiCounterGaps:
              unknown && gaps.every((field) => num(unknown[field]) !== undefined)
                ? gaps.reduce((sum, field) => sum + (num(unknown[field]) ?? 0), 0)
                : undefined,
          },
        ] as const,
      ];
    }),
  );
  const pricing = obj(tokens?.pricing);
  const source = str(pricing?.source);
  const asOf = str(pricing?.as_of);
  return {
    priceCatalogs: source && asOf ? [{ host: "", source, asOf }] : undefined,
    groupBy: str(root?.group_by) ?? "",
    rows: raw.flatMap((entry) => {
      const o = obj(entry);
      if (!o) return [];
      return [
        {
          harness: str(o.harness) ?? "unknown",
          model: str(o.model) || undefined,
          effort: str(o.effort) || undefined,
          modelHarness: str(o.model_harness) || undefined,
          thread: str(o.thread) || undefined,
          title: str(o.title) || undefined,
          project: str(o.project) || undefined,
          day: str(o.day) || undefined,
          parentId: str(o.parent_id) || undefined,
          parentTitle: str(o.parent_title) || undefined,
          longestTurnMs: num(o.longest_turn_ms),
          ...(breakdown ? { groupLabel: tokenKey(o) } : {}),
          ...(breakdown || group === "model_effort" ? byGroup.get(tokenKey(o)) : undefined),
          ...parseTotals(o),
        },
      ];
    }),
    totals: parseTotals(obj(root?.totals)),
    truncated: root?.truncated === true,
    // A thread row always carries these keys, as null when it has no parent;
    // an older engine that does not know them has neither key.
    parentsReported: raw.some((entry) => {
      const row = obj(entry);
      return row?.parent_id !== undefined || row?.parent_title !== undefined;
    }),
  };
}

// ---------------------------------------------------------------- payload capture

/**
 * Whether the engine keeps the bodies it records (`docs/data-store.md` ›
 * Captured payloads), from `_rustcode/config/telemetry`
 * (`engine/src/acp/telemetry.rs`). Both are off by default and global: a
 * checked-out project cannot turn them on. The engine reads them when it
 * starts, so Settings offers a restart after a change.
 */
export interface PayloadCapture {
  /** `capture_provider_payloads`: each built-in harness request body. */
  providerPayloads: boolean;
  /** `capture_harness_rpc_payloads`: each message exchanged with a harness. */
  harnessRpcPayloads: boolean;
}

export function parsePayloadCapture(result: Json | undefined): PayloadCapture {
  const root = obj(result);
  // An older engine answers nothing, which is capture off.
  return {
    providerPayloads: bool(root?.providerPayloads) ?? false,
    harnessRpcPayloads: bool(root?.harnessRpcPayloads) ?? false,
  };
}
