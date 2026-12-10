// Auto-compaction decided by RustCode and run with the harness's own compaction
// (issue 3170). The decision is pure: a clock and a usage gauge go in, one action
// comes out. autoCompactRun.ts owns the timers and the prompt, so this file stays
// testable without React, the engine or a model turn.
//
// One rule: right after a turn ends above the size threshold, while the prompt
// cache is warm. Never later: opening an old thread, a restart or a settings
// change must not compact a thread the reader is looking at, nor pay a cold
// cache to summarise it. A chain of turns (a queued message, a delegate's wake)
// compacts between two of them, so long work carries on with a small context.

import type { ThreadStatus } from "../acp/v2";

export type AutoCompactMode = "off" | "size";

/** How a harness's own compaction behaves. */
export interface AutoCompactPolicy {
  /** RustCode compacts the thread when a turn ends above the size threshold. */
  size: boolean;
}

export interface AutoCompactSettings {
  mode: AutoCompactMode;
  /** The context size in harness tokens at which the rule fires. */
  threshold: number;
}

export const AUTO_COMPACT_MODES: { value: AutoCompactMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "size", label: "After a turn" },
];

export const AUTO_COMPACT_DEFAULT_THRESHOLD = 150_000;
export const AUTO_COMPACT_MIN_THRESHOLD = 20_000;
export const AUTO_COMPACT_MAX_THRESHOLD = 500_000;
/** Claude Code's prompt cache expires after about five minutes; past this a compaction re-reads the whole thread cold. */
export const AUTO_COMPACT_AFTER_TURN_MS = 4.5 * 60_000;

export const DEFAULT_AUTO_COMPACT: AutoCompactSettings = {
  // Off: RustCode compacts only when the user turned it on in Settings.
  mode: "off",
  threshold: AUTO_COMPACT_DEFAULT_THRESHOLD,
};

export function clampAutoCompactThreshold(value: number): number {
  if (!Number.isFinite(value)) return AUTO_COMPACT_DEFAULT_THRESHOLD;
  return Math.min(AUTO_COMPACT_MAX_THRESHOLD, Math.max(AUTO_COMPACT_MIN_THRESHOLD, Math.round(value)));
}

/** `cache` is the retired "Also before the cache expires" mode: it reads as the size rule now. */
export function parseAutoCompactMode(value: unknown): AutoCompactMode {
  if (value === "cache") return "size";
  return value === "off" || value === "size" ? value : DEFAULT_AUTO_COMPACT.mode;
}

/** The setting as app storage has it: a JSON object, or an older plain mode string. */
export function parseAutoCompactSettings(raw: string | null): AutoCompactSettings {
  if (!raw) return DEFAULT_AUTO_COMPACT;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "string") {
      return { ...DEFAULT_AUTO_COMPACT, mode: parseAutoCompactMode(parsed) };
    }
    if (parsed && typeof parsed === "object") {
      const value = parsed as { mode?: unknown; threshold?: unknown };
      const threshold =
        typeof value.threshold === "number" ? value.threshold : DEFAULT_AUTO_COMPACT.threshold;
      return {
        mode: parseAutoCompactMode(value.mode),
        threshold: clampAutoCompactThreshold(threshold),
      };
    }
  } catch {
    // Not JSON: a mode written by an older build.
  }
  return { ...DEFAULT_AUTO_COMPACT, mode: parseAutoCompactMode(raw) };
}

/**
 * Whether RustCode compacts threads of this harness. The built-in harness
 * compacts before a request on its own, so RustCode leaves it alone; every
 * other harness that can compact (Claude Code, Codex, an ACP agent with
 * `/compact`) gets the size rule.
 */
export function autoCompactPolicy(harnessId: string, kind?: string): AutoCompactPolicy {
  if (kind === "builtin" || harnessId === "rustcode") return { size: false };
  return { size: true };
}

export interface AutoCompactInput {
  settings: AutoCompactSettings;
  policy: AutoCompactPolicy;
  /** The harness advertises compaction (built-in, Codex, or `/compact` in its commands). */
  canCompact: boolean;
  /** The last `used` from a `usage_update`, the harness's own token count. */
  usedTokens?: number;
  /** The app's clock. */
  now: number;
  /** When the thread's last turn ended; the cache clock starts there. */
  idleSince?: number;
  status: ThreadStatus;
  running: boolean;
  queued: number;
  approvals: number;
  /** The thread waits for its plan's limit to reset. */
  limitWaiting: boolean;
  /** The thread was snoozed by the user. */
  snoozed: boolean;
  /** The user has started typing in the thread since it went idle. */
  typing: boolean;
  /** An automatic compaction already ran in this idle period. */
  compactedThisIdle: boolean;
  /** The thread was started by another thread (`_meta.rustcode.parent`). */
  delegated: boolean;
  /** A live link from its orchestrator still waits on or talks to it. */
  orchestratorTalking: boolean;
}

export type AutoCompactDecision = { action: "none"; reason: string } | { action: "compact"; before: number };

const NONE = (reason: string): AutoCompactDecision => ({ action: "none", reason });

/** The one place the rule and its guards are decided. */
export function autoCompactDecision(input: AutoCompactInput): AutoCompactDecision {
  if (input.settings.mode === "off") return NONE("off");
  if (!input.canCompact) return NONE("harness cannot compact");
  if (!input.policy.size) return NONE("nothing to do on this harness");
  if (input.running || input.status === "running") return NONE("turn running");
  if (input.status === "needs_input" || input.approvals > 0) return NONE("approval pending");
  if (input.queued > 0) return NONE("message queued");
  if (input.limitWaiting) return NONE("usage limit wait pending");
  if (input.snoozed) return NONE("thread snoozed");
  if (input.typing) return NONE("user typing");
  if (input.status === "done") return NONE("thread settled");
  if (input.delegated && !input.orchestratorTalking) return NONE("orchestrator is not talking to it");
  if (input.compactedThisIdle) return NONE("already compacted this idle period");
  if (input.idleSince === undefined) return NONE("no turn ended");
  if (input.now - input.idleSince > AUTO_COMPACT_AFTER_TURN_MS) return NONE("the turn ended too long ago");

  const before = input.usedTokens;
  if (before === undefined || before <= 0) return NONE("no context measured");
  if (before < input.settings.threshold) return NONE("below the threshold");
  return { action: "compact", before };
}

/** Reasons that only say a compaction is under way or already done: not worth a log line. */
const ROUTINE = new Set(["turn running", "message queued", "already compacted this idle period"]);

/** Why a thread over its threshold was left alone, or undefined when there is nothing to explain. */
export function skipWorthLogging(input: AutoCompactInput, decision: AutoCompactDecision): string | undefined {
  if (decision.action !== "none" || input.settings.mode === "off") return undefined;
  if ((input.usedTokens ?? 0) < input.settings.threshold) return undefined;
  return ROUTINE.has(decision.reason) ? undefined : decision.reason;
}

/** What the "Compacting context…" divider says when RustCode started the compaction. */
export function autoCompactingText(threshold: number): string {
  return `Compacting context (auto, over ${Math.round(threshold / 1_000)}k)…`;
}

/** The card a compaction leaves says it ran on its own, not that the user asked. */
export function automaticCompactionText(text: string): string {
  const clean = text.replace(/^🧹\s*/, "").trim();
  if (/^compacted automatically\b/i.test(clean)) return clean;
  if (/^(history|context) compacted\.?$/i.test(clean)) return "Compacted automatically.";
  const rest = clean.replace(/^(history|context) compacted\b[:\s-]*/i, "").trim();
  return rest ? `Compacted automatically: ${rest}` : "Compacted automatically.";
}

// Carrying on after the app compacted a thread it was still working on. RustCode
// runs a harness's own compaction as a turn of its own (`/compact`), and that
// turn does the thread's work no further: on a thread that still owed work (a
// delegate in flight, a background command) the chat simply stopped there, and
// nothing resumed it until something woke it. The continue below is the thread's
// own turn again, marked so it reads as a divider and never as a message the
// user typed.

/**
 * The first line of the continue prompt: what the transcript's divider says. The
 * rest is for the model, so the divider never carries instructions to the reader.
 */
export const CONTINUE_AFTER_COMPACTION_LINE = "Continued after compaction";
export const CONTINUE_AFTER_COMPACTION_TEXT = `${CONTINUE_AFTER_COMPACTION_LINE}\n\nYour context was compacted automatically. Nothing you were doing was cancelled: continue the task where you left off.`;

export interface ContinueAfterCompactionInput {
  /** How the compaction's own turn ended. */
  outcome: "completed" | "cancelled" | "failed" | "skipped";
  /** The thread still owes work it started: a live delegate link. */
  workInFlight: boolean;
  /** A turn already runs, or a message is queued: something else carries the thread on. */
  running: boolean;
  queued: number;
  /** The user has started typing in the thread: they have it back. */
  typing: boolean;
  /** The turn before the compaction was stopped by the user, or failed. */
  interrupted: boolean;
  /**
   * Another turn already ran since the compaction started: the message that waited in the queue
   * behind it (a wake for a delegate that settled during the compaction, or what the user typed
   * meanwhile) is the thread's next step, and it ran when the compaction's own turn ended.
   */
  carriedOn: boolean;
  /** The user put the thread away while it compacted: snoozed it, or settled it. */
  putAway: boolean;
}

/**
 * Whether the thread carries on by itself after the app compacted it. One answer
 * for the store and its tests: a compaction the user stopped, a turn that failed,
 * a thread the user is typing in or that something else already resumed, and a
 * thread whose work is finished all end the question here. One continue per
 * compaction is structural: `runAutoCompact` asks this once, when its own turn ends.
 */
export function shouldContinueAfterCompaction(input: ContinueAfterCompactionInput): boolean {
  // Stopped by the user, or the harness failed: the chat says so, and the thread is theirs.
  if (input.outcome !== "completed") return false;
  if (input.interrupted) return false;
  if (input.typing) return false;
  // A wake, a queued message or another turn is already the thread's next step.
  if (input.running || input.queued > 0) return false;
  if (input.carriedOn) return false;
  // Snoozed or settled while it compacted: the user put the thread away, and an automatic turn may
  // not bring it back.
  if (input.putAway) return false;
  // A thread that finished everything it was doing is not resurrected by a compaction.
  return input.workInFlight;
}

/** The threshold the context bar marks, when the rule applies to this thread's harness. */
export function autoCompactMark(
  settings: AutoCompactSettings,
  policy: AutoCompactPolicy,
): number | undefined {
  return settings.mode !== "off" && policy.size ? settings.threshold : undefined;
}
