import { describe, expect, test } from "bun:test";
import {
  NEW_THREAD_PROMPT_COUNT,
  NEW_THREAD_TITLES,
  pickNewThreadTitle,
  pickStarterPrompts,
  STARTER_PROMPTS,
} from "./newThreadPrompts";

describe("new thread titles", () => {
  test("has distinct, non-empty titles with and without a project", () => {
    expect(NEW_THREAD_TITLES.length).toBeGreaterThan(1);
    expect(NEW_THREAD_TITLES.every((title) => title.before.trim() && title.withoutProject.trim())).toBe(true);
    expect(new Set(NEW_THREAD_TITLES.map((title) => title.before)).size).toBe(NEW_THREAD_TITLES.length);
    expect(new Set(NEW_THREAD_TITLES.map((title) => title.withoutProject)).size).toBe(
      NEW_THREAD_TITLES.length,
    );
  });

  test("picks titles across the full range", () => {
    const last = NEW_THREAD_TITLES[NEW_THREAD_TITLES.length - 1];
    expect(last).toBeDefined();
    expect(pickNewThreadTitle(() => 0)).toEqual(NEW_THREAD_TITLES[0]);
    expect(pickNewThreadTitle(() => 0.9999)).toEqual(last!);
  });
});

describe("starter prompts", () => {
  test("has distinct ids, labels, and prompts including RustCode usage stats", () => {
    expect(STARTER_PROMPTS.every((item) => item.id.trim() && item.label.trim() && item.prompt.trim())).toBe(
      true,
    );
    expect(new Set(STARTER_PROMPTS.map((item) => item.id)).size).toBe(STARTER_PROMPTS.length);
    expect(new Set(STARTER_PROMPTS.map((item) => item.label)).size).toBe(STARTER_PROMPTS.length);
    expect(STARTER_PROMPTS.some((item) => item.id === "usage-stats")).toBe(true);
  });

  test("picks distinct prompts and respects project availability", () => {
    const withProject = pickStarterPrompts(NEW_THREAD_PROMPT_COUNT, {
      hasProject: true,
      rng: () => 0.5,
    });
    expect(withProject).toHaveLength(NEW_THREAD_PROMPT_COUNT);
    expect(new Set(withProject.map((item) => item.id)).size).toBe(NEW_THREAD_PROMPT_COUNT);

    const withoutProject = pickStarterPrompts(NEW_THREAD_PROMPT_COUNT, {
      hasProject: false,
      rng: () => 0.25,
    });
    expect(withoutProject).toHaveLength(NEW_THREAD_PROMPT_COUNT);
    expect(withoutProject.every((item) => !item.needsProject)).toBe(true);
  });
});
