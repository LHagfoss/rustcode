/**
 * The hidden-model preference behind Settings › Statistics: a set of `harness/model` keys kept in
 * app storage, read leniently so a stale or foreign value never hides a row by accident.
 */

import { describe, expect, test } from "bun:test";
import { hiddenKeys, modelKey, withHidden } from "./usagePrefs";

describe("hidden models", () => {
  test("a key names the harness and the id the store recorded", () => {
    expect(modelKey("codex", "gpt-6.2-sol")).toBe("codex/gpt-6.2-sol");
    expect(modelKey("codex", "")).toBe("codex/");
  });

  test("a stored value is read leniently", () => {
    expect([...hiddenKeys(["a/b", 3, "", null, "c/d"])]).toEqual(["a/b", "c/d"]);
    expect([...hiddenKeys("codex/gpt-6.2-sol")]).toEqual([]);
    expect([...hiddenKeys(undefined)]).toEqual([]);
  });

  test("hiding and restoring are each other's undo, and a no-op changes nothing", () => {
    const none = new Set<string>();
    const hidden = withHidden(none, "codex/gpt-6.2-sol", true);
    expect([...hidden]).toEqual(["codex/gpt-6.2-sol"]);
    expect(withHidden(hidden, "codex/gpt-6.2-sol", false).size).toBe(0);
    expect(withHidden(hidden, "codex/gpt-6.2-sol", true)).toBe(hidden);
    expect(withHidden(none, "codex/gpt-6.2-sol", false)).toBe(none);
  });
});
