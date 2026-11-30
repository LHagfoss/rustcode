import { describe, expect, test } from "bun:test";
import { boundTips, NEW_THREAD_TIPS } from "./newThreadTips";

describe("new thread tips", () => {
  test("has distinct, non-empty tips", () => {
    expect(NEW_THREAD_TIPS.every((tip) => tip.text.trim() && tip.command.trim())).toBe(true);
    expect(new Set(NEW_THREAD_TIPS.map((tip) => tip.text)).size).toBe(NEW_THREAD_TIPS.length);
  });
  test("excludes unbound commands and handles none bound", () => {
    const overrides = Object.fromEntries(NEW_THREAD_TIPS.map((tip) => [tip.command, ""]));
    expect(boundTips(overrides)).toEqual([]);
    overrides["new-thread"] = "mod+n";
    expect(boundTips(overrides).map((tip) => tip.command)).toEqual(["new-thread"]);
    expect(boundTips({}).length).toBe(NEW_THREAD_TIPS.length);
  });
});
