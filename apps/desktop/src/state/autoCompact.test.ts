import { describe, expect, test } from "bun:test";
import {
  AUTO_COMPACT_AFTER_TURN_MS,
  AUTO_COMPACT_DEFAULT_THRESHOLD,
  type AutoCompactInput,
  autoCompactDecision,
  autoCompactingText,
  autoCompactMark,
  autoCompactPolicy,
  automaticCompactionText,
  CONTINUE_AFTER_COMPACTION_LINE,
  CONTINUE_AFTER_COMPACTION_TEXT,
  type ContinueAfterCompactionInput,
  clampAutoCompactThreshold,
  DEFAULT_AUTO_COMPACT,
  parseAutoCompactSettings,
  shouldContinueAfterCompaction,
  skipWorthLogging,
} from "./autoCompact";

const NOW = 1_800_000_000_000;
/** The rules are tested with the size rule on: the default is off. */
const SIZE_ON = { mode: "size" as const, threshold: AUTO_COMPACT_DEFAULT_THRESHOLD };
const input = (over: Partial<AutoCompactInput> = {}): AutoCompactInput => ({
  settings: SIZE_ON,
  policy: autoCompactPolicy("claude-code", "acp"),
  canCompact: true,
  usedTokens: 20_000,
  now: NOW,
  idleSince: NOW - 1_000,
  status: "idle",
  running: false,
  queued: 0,
  approvals: 0,
  limitWaiting: false,
  snoozed: false,
  typing: false,
  compactedThisIdle: false,
  delegated: false,
  orchestratorTalking: false,
  ...over,
});

describe("auto-compact settings", () => {
  test("a fresh install never compacts on its own; turning it on starts at 150k", () => {
    expect(DEFAULT_AUTO_COMPACT).toEqual({ mode: "off", threshold: 150_000 });
    expect(autoCompactDecision(input({ settings: DEFAULT_AUTO_COMPACT, usedTokens: 900_000 }))).toEqual({
      action: "none",
      reason: "off",
    });
    expect(AUTO_COMPACT_DEFAULT_THRESHOLD).toBe(150_000);
  });

  test("the stored mode and threshold are read back, an older string too", () => {
    expect(parseAutoCompactSettings(null)).toEqual(DEFAULT_AUTO_COMPACT);
    expect(parseAutoCompactSettings('{"mode":"size","threshold":90000}')).toEqual({
      mode: "size",
      threshold: 90_000,
    });
    expect(parseAutoCompactSettings('"off"')).toEqual({ ...DEFAULT_AUTO_COMPACT, mode: "off" });
    // A stored choice is kept, whatever the default is now.
    expect(parseAutoCompactSettings('"size"')).toEqual({ mode: "size", threshold: 150_000 });
    expect(parseAutoCompactSettings('{"mode":"size","threshold":150000}').mode).toBe("size");
    // The retired "Also before the cache expires" mode reads as the after-turn rule.
    expect(parseAutoCompactSettings('{"mode":"cache","threshold":150000}').mode).toBe("size");
    expect(parseAutoCompactSettings('"cache"').mode).toBe("size");
    expect(parseAutoCompactSettings("nonsense")).toEqual(DEFAULT_AUTO_COMPACT);
  });

  test("the threshold stays in its range", () => {
    expect(clampAutoCompactThreshold(1)).toBe(20_000);
    expect(clampAutoCompactThreshold(9_000_000)).toBe(500_000);
    expect(clampAutoCompactThreshold(Number.NaN)).toBe(150_000);
  });

  test("every harness that can compact gets the rule, except the built-in one", () => {
    expect(autoCompactPolicy("claude-code", "acp")).toEqual({ size: true });
    expect(autoCompactPolicy("codex", "codex")).toEqual({ size: true });
    expect(autoCompactPolicy("rustcode", "builtin")).toEqual({ size: false });
    expect(autoCompactPolicy("gemini", "acp")).toEqual({ size: true });
  });
});

describe("the context size after a turn", () => {
  test("compacts at once at the threshold and never below it", () => {
    expect(autoCompactDecision(input({ usedTokens: 149_999 }))).toMatchObject({
      action: "none",
      reason: "below the threshold",
    });
    expect(autoCompactDecision(input({ usedTokens: 150_000 }))).toEqual({
      action: "compact",
      before: 150_000,
    });
  });

  test("does not fire while a turn runs, a message waits or an approval is open", () => {
    expect(autoCompactDecision(input({ running: true }))).toMatchObject({
      action: "none",
      reason: "turn running",
    });
    expect(autoCompactDecision(input({ status: "running" }))).toMatchObject({
      action: "none",
      reason: "turn running",
    });
    expect(autoCompactDecision(input({ queued: 1, usedTokens: 200_000 }))).toMatchObject({
      action: "none",
      reason: "message queued",
    });
    expect(autoCompactDecision(input({ approvals: 1, usedTokens: 200_000 }))).toMatchObject({
      action: "none",
      reason: "approval pending",
    });
    expect(autoCompactDecision(input({ status: "needs_input", usedTokens: 200_000 }))).toMatchObject({
      action: "none",
      reason: "approval pending",
    });
    expect(autoCompactDecision(input({ limitWaiting: true, usedTokens: 200_000 }))).toMatchObject({
      action: "none",
      reason: "usage limit wait pending",
    });
    expect(autoCompactDecision(input({ snoozed: true, usedTokens: 200_000 }))).toMatchObject({
      action: "none",
      reason: "thread snoozed",
    });
  });

  test("stops for the user, a settled thread, a delegate nobody talks to, and a second time", () => {
    expect(autoCompactDecision(input({ typing: true, usedTokens: 200_000 }))).toMatchObject({
      action: "none",
      reason: "user typing",
    });
    expect(autoCompactDecision(input({ status: "done", usedTokens: 200_000 }))).toMatchObject({
      action: "none",
      reason: "thread settled",
    });
    expect(autoCompactDecision(input({ delegated: true, usedTokens: 200_000 }))).toMatchObject({
      action: "none",
      reason: "orchestrator is not talking to it",
    });
    expect(
      autoCompactDecision(input({ delegated: true, orchestratorTalking: true, usedTokens: 200_000 })).action,
    ).toBe("compact");
    expect(autoCompactDecision(input({ compactedThisIdle: true, usedTokens: 200_000 }))).toMatchObject({
      action: "none",
      reason: "already compacted this idle period",
    });
  });

  test("a harness without compaction is skipped", () => {
    expect(autoCompactDecision(input({ canCompact: false, usedTokens: 500_000 }))).toMatchObject({
      action: "none",
      reason: "harness cannot compact",
    });
    expect(autoCompactDecision(input({ policy: { size: false } }))).toMatchObject({
      action: "none",
      reason: "nothing to do on this harness",
    });
  });
});

describe("only right after a turn, while the cache is warm", () => {
  test("an unread answer does not hold it back: it compacts before the reader comes back", () => {
    expect(autoCompactDecision(input({ usedTokens: 200_000 })).action).toBe("compact");
  });

  test("opening, reading or coming back to a thread later never compacts it", () => {
    expect(
      autoCompactDecision(input({ usedTokens: 200_000, idleSince: NOW - AUTO_COMPACT_AFTER_TURN_MS })).action,
    ).toBe("compact");
    expect(
      autoCompactDecision(input({ usedTokens: 200_000, idleSince: NOW - AUTO_COMPACT_AFTER_TURN_MS - 1 })),
    ).toMatchObject({ action: "none", reason: "the turn ended too long ago" });
    expect(autoCompactDecision(input({ usedTokens: 200_000, idleSince: undefined }))).toMatchObject({
      action: "none",
      reason: "no turn ended",
    });
  });

  test("Codex gets the rule too", () => {
    const policy = autoCompactPolicy("codex", "codex");
    expect(autoCompactDecision(input({ policy, usedTokens: 200_000 })).action).toBe("compact");
  });
});

describe("what the thread shows", () => {
  test("an automatic compaction names itself", () => {
    expect(automaticCompactionText("🧹 History compacted: reduced context from 161495 to 4200 tokens.")).toBe(
      "Compacted automatically: reduced context from 161495 to 4200 tokens.",
    );
    expect(
      automaticCompactionText(
        "Context compacted: Codex summarized the conversation to free the context window.",
      ),
    ).toBe("Compacted automatically: Codex summarized the conversation to free the context window.");
    expect(automaticCompactionText("Compacted automatically.")).toBe("Compacted automatically.");
    expect(automaticCompactionText("Context compacted.")).toBe("Compacted automatically.");
  });

  test("the divider says RustCode started the compaction, and why", () => {
    expect(autoCompactingText(150_000)).toBe("Compacting context (auto, over 150k)…");
  });

  test("the context bar marks the threshold only while the rule applies", () => {
    const claude = autoCompactPolicy("claude-code", "acp");
    expect(autoCompactMark(DEFAULT_AUTO_COMPACT, claude)).toBeUndefined();
    expect(autoCompactMark(SIZE_ON, claude)).toBe(150_000);
    expect(autoCompactMark({ mode: "off", threshold: 150_000 }, claude)).toBeUndefined();
    expect(autoCompactMark(SIZE_ON, autoCompactPolicy("rustcode", "builtin"))).toBeUndefined();
  });
});

describe("carrying on after a compaction", () => {
  const continueInput = (over: Partial<ContinueAfterCompactionInput> = {}): ContinueAfterCompactionInput => ({
    outcome: "completed",
    workInFlight: true,
    running: false,
    queued: 0,
    typing: false,
    interrupted: false,
    carriedOn: false,
    putAway: false,
    ...over,
  });

  test("a thread that still owes work carries on", () => {
    expect(shouldContinueAfterCompaction(continueInput())).toBe(true);
    // The prompt is a divider line for the chat and words for the model, never a user message.
    const [line] = CONTINUE_AFTER_COMPACTION_TEXT.split("\n");
    expect(line).toBe(CONTINUE_AFTER_COMPACTION_LINE);
  });

  test("a thread whose work is finished is not handed another turn", () => {
    expect(shouldContinueAfterCompaction(continueInput({ workInFlight: false }))).toBe(false);
  });

  test("the user's stop, a failed turn and a compaction with no outcome leave the thread alone", () => {
    expect(shouldContinueAfterCompaction(continueInput({ interrupted: true }))).toBe(false);
    expect(shouldContinueAfterCompaction(continueInput({ outcome: "cancelled" }))).toBe(false);
    expect(shouldContinueAfterCompaction(continueInput({ outcome: "failed" }))).toBe(false);
    expect(shouldContinueAfterCompaction(continueInput({ outcome: "skipped" }))).toBe(false);
    expect(shouldContinueAfterCompaction(continueInput({ typing: true }))).toBe(false);
  });

  test("a wake or a queued message already carries the thread on", () => {
    expect(shouldContinueAfterCompaction(continueInput({ running: true }))).toBe(false);
    expect(shouldContinueAfterCompaction(continueInput({ queued: 1 }))).toBe(false);
    // The row ran when the compaction's turn ended, so the thread is already back at work.
    expect(shouldContinueAfterCompaction(continueInput({ carriedOn: true }))).toBe(false);
  });

  test("a thread the user put away while it compacted is not brought back", () => {
    expect(shouldContinueAfterCompaction(continueInput({ putAway: true }))).toBe(false);
  });
});

describe("logging a skip", () => {
  const over = { usedTokens: 200_000 };
  const why = (patch: Parameters<typeof input>[0]) =>
    skipWorthLogging(input(patch), autoCompactDecision(input(patch)));

  test("says why a thread over the threshold was left alone, and nothing otherwise", () => {
    expect(why({ ...over, snoozed: true })).toBe("thread snoozed");
    expect(why({ ...over, running: true })).toBeUndefined();
    expect(why({ ...over, compactedThisIdle: true })).toBeUndefined();
    expect(why({ usedTokens: 10, snoozed: true })).toBeUndefined();
    expect(why(over)).toBeUndefined();
  });
});
