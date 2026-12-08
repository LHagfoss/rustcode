import { setDraft, startNewThread, useApp } from "./store";
import { LOCAL_HOST, splitThreadKey } from "./threadKeys";

export const TRIAGE_PROMPT_MARKER = "Triage a RustCode issue";

export interface TriageContext {
  threadId?: string | null;
  harness?: string | null;
  model?: string | null;
  cwd?: string | null;
  branch?: string | null;
  error?: string | null;
  machine?: string | null;
  enginePhase?: string | null;
}

/** Whether a composer draft was opened by the RustCode issue triage flow. */
export function isTriageDraft(draft: string | undefined | null): boolean {
  return !!draft && draft.startsWith(TRIAGE_PROMPT_MARKER);
}

/**
 * Builds the guided triage prompt that "Triage a RustCode issue" (⌘K, `/triage`,
 * Settings › Diagnostics) seeds a new thread with. Captures live context from the
 * active thread when available and walks the agent through evidence gathering,
 * safety/privacy rules, duplicate checking and explicit approval before filing.
 */
export function triageIssuePrompt(input?: string | TriageContext | null): string {
  const ctx: TriageContext = typeof input === "string" ? { threadId: input } : (input ?? {});
  const facts: string[] = [];
  if (ctx.threadId) {
    const rawId = splitThreadKey(ctx.threadId).id;
    facts.push(`- Thread: \`${rawId}\` (\`rc threads path ${rawId}\`)`);
  }
  if (ctx.harness) facts.push(`- Harness: ${ctx.harness}${ctx.model ? ` (${ctx.model})` : ""}`);
  if (ctx.cwd) facts.push(`- Folder: \`${ctx.cwd}\`${ctx.branch ? ` (branch \`${ctx.branch}\`)` : ""}`);
  if (ctx.machine) facts.push(`- Machine: ${ctx.machine}`);
  if (ctx.enginePhase && ctx.enginePhase !== "ready") facts.push(`- Engine status: ${ctx.enginePhase}`);
  if (ctx.error) facts.push(`- Last thread error: ${ctx.error.trim().slice(0, 240)}`);

  const contextBlock = facts.length > 0 ? `\n\nContext captured from the app:\n${facts.join("\n")}` : "";
  const threadStep = ctx.threadId
    ? `Inspect thread \`${splitThreadKey(ctx.threadId).id}\` first (\`rc threads path ${splitThreadKey(ctx.threadId).id}\` — check \`history.json\`, \`logs/debug.log\`, and \`performance.json\`), then check`
    : "Check";

  return `${TRIAGE_PROMPT_MARKER} and prepare a concise root-cause diagnosis or GitHub issue grounded in local evidence.${contextBlock}

Playbook:
1. If the description below is brief or missing, ask what happened, expected vs actual behavior, and invite screenshots or repro steps.
2. Gather evidence (read-only): ${threadStep} \`rc status --json\`, recent failures in \`rc data query "SELECT * FROM tool_failure_rates ORDER BY day DESC, failures DESC LIMIT 20"\`, \`operational_events\` (\`turn.summary\`, \`tools.batch.finish\`, budget/recovery events), and \`rc feedback list --limit 20\`.
3. Stay safe: you are running inside RustCode, so never kill or restart the running engine or edit \`~/.config/rustcode\` live state without explicit approval. Never read or quote \`credentials.json\`, \`provider-accounts.json\`, tokens, emails, or home paths.
4. Check upstream before filing: search \`gh issue list --repo lhagfoss/rustcode --state all --search "<keywords>"\` and prefer commenting on an existing duplicate with fresh evidence.
5. Present what you found and let me choose: explain/workaround now, file a GitHub issue, or both. Show the complete final issue title and body and wait for my explicit yes before posting.

What went wrong: `;
}

/**
 * Starts a new thread (on the active thread's machine when remote) seeded with
 * the triage playbook and context captured from the open thread.
 */
export function triageIssueWithAgent(threadId?: string | null) {
  const s = useApp.getState();
  const sourceKey = threadId ?? s.selectedId;
  const parsed = sourceKey ? splitThreadKey(sourceKey) : null;
  const host = parsed?.host ?? LOCAL_HOST;
  const live = sourceKey ? s.threads[sourceKey] : undefined;
  const summary = sourceKey ? s.sessions.find((item) => item.id === sourceKey) : undefined;
  const ctx: TriageContext = {
    threadId: sourceKey,
    harness: live?.harness?.id ?? summary?.harness ?? null,
    model: summary?.model ?? null,
    cwd: live?.cwd ?? summary?.cwd ?? null,
    branch: live?.worktree?.branch ?? summary?.worktree?.branch ?? null,
    error: live?.error ?? null,
    machine: host ? (s.machineNames[host] ?? host) : null,
    enginePhase: s.engine.phase,
  };
  startNewThread(undefined, host || undefined);
  setDraft("new", triageIssuePrompt(ctx));
}
