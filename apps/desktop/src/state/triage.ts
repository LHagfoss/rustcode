import { redact, type SystemInfo } from "../lib/diagnostics";
import { systemInfo, threadLogTail } from "../lib/native";
import { setDraft, startNewThread, useApp } from "./store";
import { LOCAL_HOST, splitThreadKey } from "./threadKeys";

export const TRIAGE_PROMPT_MARKER = "Triage a RustCode issue";

/** Lines of the source thread's log the draft carries. */
export const TRIAGE_LOG_LINES = 60;

/** Where an issue goes when the checkout cannot name its own remote. */
export const TRIAGE_REPO = "lhagfoss/rustcode";

const ERROR_CHARS = 600;
const EVIDENCE_CHARS = 6_000;

export interface TriageContext {
  threadId?: string | null;
  harness?: string | null;
  model?: string | null;
  cwd?: string | null;
  branch?: string | null;
  error?: string | null;
  machine?: string | null;
  enginePhase?: string | null;
  /** What `triageEvidence` made of the source thread, already redacted. */
  evidence?: string | null;
}

export interface TriageEvidenceInput {
  system?: Partial<SystemInfo> | null;
  enginePhase?: string | null;
  error?: string | null;
  logTail?: string | null;
  home?: string | null;
}

/** Whether a composer draft was opened by the RustCode issue triage flow. */
export function isTriageDraft(draft: string | undefined | null): boolean {
  return !!draft && draft.startsWith(TRIAGE_PROMPT_MARKER);
}

/**
 * Everything the app can read about the failing thread, redacted here rather
 * than by the agent later: the system, the engine's phase, the turn's own error
 * and the tail of the thread log. Null when there is nothing to say.
 */
export function triageEvidence(input: TriageEvidenceInput): string | null {
  const facts: string[] = [];
  const system = input.system;
  if (system) {
    const os = [system.os, system.osVersion, system.arch].filter(Boolean).join(" ");
    if (os) facts.push(`- System: ${os}`);
    if (system.appVersion) facts.push(`- App version: ${system.appVersion}`);
  }
  if (input.enginePhase) facts.push(`- Engine: ${input.enginePhase}`);
  const error = input.error?.trim();
  if (error) facts.push(`- Failing turn: ${cap(redact(error, input.home), ERROR_CHARS)}`);
  const tail = input.logTail?.trim();
  const log = tail
    ? `\n\nLast ${TRIAGE_LOG_LINES} lines of the thread log:\n~~~\n${cap(redact(tail, input.home), EVIDENCE_CHARS)}\n~~~`
    : "";
  if (facts.length === 0 && !log) return null;
  return `${facts.join("\n")}${log}`;
}

function cap(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * Builds the guided triage prompt that "Triage a RustCode issue" (⌘K, `/triage`,
 * Settings › Diagnostics) seeds a new thread with. It carries the evidence the
 * app already gathered, and walks the agent through the fence, the duplicate
 * check and the approval before anything is posted.
 */
export function triageIssuePrompt(input?: string | TriageContext | null): string {
  const ctx: TriageContext = typeof input === "string" ? { threadId: input } : (input ?? {});
  const rawId = ctx.threadId ? splitThreadKey(ctx.threadId).id : null;
  const facts: string[] = [];
  if (rawId) facts.push(`- Thread: \`${rawId}\` (\`rc threads path ${rawId}\`)`);
  if (ctx.harness) facts.push(`- Harness: ${ctx.harness}${ctx.model ? ` (${ctx.model})` : ""}`);
  if (ctx.cwd) facts.push(`- Folder: \`${ctx.cwd}\`${ctx.branch ? ` (branch \`${ctx.branch}\`)` : ""}`);
  if (ctx.machine) facts.push(`- Machine: ${ctx.machine}`);

  const contextBlock = facts.length > 0 ? `\n\nContext captured from the app:\n${facts.join("\n")}` : "";
  const evidenceBlock = ctx.evidence
    ? `\n\nEvidence captured in the app, already redacted — read this before running anything:\n${ctx.evidence}`
    : "";
  const deeper = rawId
    ? `the thread's own files (\`rc threads path ${rawId}\`: \`history.json\`, \`logs/debug.log\`, \`performance.json\`), \`rc status --json\``
    : "`rc status --json`";

  return `${TRIAGE_PROMPT_MARKER} and prepare a concise root-cause diagnosis or GitHub issue grounded in local evidence.${contextBlock}${evidenceBlock}

Playbook:
1. If the description below is brief or missing, ask what happened, expected vs actual behavior, and invite screenshots or repro steps.
2. Start from the evidence above. Only where it does not answer the question, gather more (read-only): ${deeper}, recent failures in \`rc data query "SELECT * FROM tool_failure_rates ORDER BY day DESC, failures DESC LIMIT 20"\`, \`operational_events\` (\`turn.summary\`, \`tools.batch.finish\`, budget/recovery events), and \`rc feedback list --limit 20\`.
3. The fence, for this whole turn: never restart, kill or reconfigure the running engine; never write to \`~/.config/rustcode\`, this repository, or any other; never open or quote \`credentials.json\`, \`provider-accounts.json\`, tokens, emails or home paths; and never comment on, close, merge or label an issue or pull request.
4. Check \`gh\` before promising anything: \`gh auth status\`. If it is missing or signed out, say so and work from local evidence alone.
5. Check upstream before filing: take the repo from \`gh repo view --json nameWithOwner --jq .nameWithOwner\` (else \`${TRIAGE_REPO}\`), search \`gh issue list --repo <repo> --state all --search "<keywords>"\`, and prefer commenting on an existing duplicate with fresh evidence.
6. Present what you found and let me choose: explain/workaround now, file a GitHub issue, or both. Show the complete final issue title and body and wait for my explicit yes before posting.

What went wrong: `;
}

/**
 * Starts a new thread (on the active thread's machine when remote) seeded with
 * the triage playbook and the evidence the app read from the open thread. A
 * draft already typed there is kept below "What went wrong".
 */
export async function triageIssueWithAgent(threadId?: string | null) {
  const s = useApp.getState();
  const sourceKey = threadId ?? s.selectedId;
  const parsed = sourceKey ? splitThreadKey(sourceKey) : null;
  const host = parsed?.host ?? LOCAL_HOST;
  const rawId = parsed?.id ?? null;
  const live = sourceKey ? s.threads[sourceKey] : undefined;
  const summary = sourceKey ? s.sessions.find((item) => item.id === sourceKey) : undefined;
  const prior = s.drafts.new?.trim() ?? "";
  const kept = prior && !isTriageDraft(prior) ? prior : "";

  const [system, logTail] = await Promise.all([
    systemInfo().catch(() => null),
    rawId && host === LOCAL_HOST ? tailOf(rawId, TRIAGE_LOG_LINES) : Promise.resolve(null),
  ]);
  const error = live?.error ?? null;
  const evidence = triageEvidence({
    system,
    enginePhase: s.engine.phase,
    error,
    logTail,
    home: system?.home,
  });

  const ctx: TriageContext = {
    threadId: sourceKey,
    harness: live?.harness?.id ?? summary?.harness ?? null,
    model: summary?.model ?? null,
    cwd: live?.cwd ?? summary?.cwd ?? null,
    branch: live?.worktree?.branch ?? summary?.worktree?.branch ?? null,
    error,
    machine: host ? (s.machineNames[host] ?? host) : null,
    enginePhase: s.engine.phase,
    evidence,
  };
  startNewThread(undefined, host || undefined);
  setDraft("new", `${triageIssuePrompt(ctx)}${kept}`);
}

async function tailOf(id: string, lines: number): Promise<string | null> {
  try {
    return await threadLogTail(id, lines);
  } catch {
    return null;
  }
}
