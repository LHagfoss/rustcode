import { describe, expect, test } from "bun:test";
import { SETTINGS_SECTIONS, settingsSection } from "../state/store";
import { createSettingsSearch, SETTINGS_INDEX, SETTINGS_RESULTS } from "./settingsIndex";

describe("settings search", () => {
  const searchSettings = createSettingsSearch();

  test("late exact titles displace partial matches without changing their order", () => {
    const partial = Array.from({ length: SETTINGS_RESULTS }, (_, i) => ({
      section: "general" as const,
      title: `Option ${i}`,
    }));
    const exact = { section: "chat" as const, title: "Option" };
    const search = createSettingsSearch([...partial, exact]);
    expect(search("OPTION")).toEqual([exact, ...partial.slice(0, -1)]);
    expect(search("1")).toEqual(partial.filter((entry) => entry.title.includes("1")));
  });

  test("finds a row by its title, in any case", () => {
    expect(searchSettings("theme")[0]?.title).toBe("Theme");
    expect(searchSettings("FOCUS").map((r) => r.title)).toContain("Tab moves focus between controls");
    expect(searchSettings("TEXT SIZE").map((r) => r.title)).toContain("Text size");
  });

  test("finds a row by its keywords and its section", () => {
    expect(searchSettings("sentry")[0]).toEqual({
      section: "general",
      title: "Send crash reports",
      keywords: "crash error report sentry panic telemetry privacy opt out",
      subpage: "This computer",
    });
    // Every word must match, in any order: the row's keywords carry the words
    // its title does not.
    const crash = searchSettings("sentry panic").map((r) => r.title);
    expect(crash).toEqual(["Send crash reports"]);
  });

  test("every word of the query has to match", () => {
    expect(searchSettings("focus sidebar")).toEqual([]);
  });

  test("nothing matches", () => {
    expect(searchSettings("zzzz")).toEqual([]);
  });

  test("an empty query returns nothing, so the nav shows the pages", () => {
    expect(searchSettings("")).toEqual([]);
    expect(searchSettings("   ")).toEqual([]);
  });

  test("shows at most 12 results", () => {
    // "shortcut" is in the keyboard rows' keywords, more than a dozen of them.
    const all = SETTINGS_INDEX.filter((e) => e.keywords?.includes("shortcut")).length;
    expect(all).toBeGreaterThan(SETTINGS_RESULTS);
    expect(searchSettings("shortcut").length).toBe(SETTINGS_RESULTS);
  });

  test("every entry names a page the panel shows, and a title", () => {
    for (const entry of SETTINGS_INDEX) {
      expect(entry.title.trim()).not.toBe("");
      expect(SETTINGS_SECTIONS).toContain(entry.section);
    }
  });

  test("every page has something to find", () => {
    for (const section of SETTINGS_SECTIONS) {
      expect(SETTINGS_INDEX.some((entry) => entry.section === section)).toBe(true);
    }
  });

  test("voice, computer use and orchestration land on their own pages, not Harnesses", () => {
    expect(searchSettings("dictation")[0]?.section).toBe("voice");
    expect(searchSettings("computer use")[0]?.section).toBe("voice");
    expect(searchSettings("workflows")[0]?.section).toBe("orchestration");
    expect(searchSettings("delegate presets")[0]?.section).toBe("orchestration");
    expect(searchSettings("merge delegate wakes")[0]?.section).toBe("orchestration");
    const harnesses = SETTINGS_INDEX.filter((entry) => entry.section === "agents").map((e) => e.title);
    expect(harnesses).not.toContain("Voice");
    expect(harnesses).not.toContain("Delegation");
  });

  test("a page id from an older build still opens a page", () => {
    // The Harnesses page kept its old `agents` id and Engine became Advanced;
    // nothing else moved.
    expect(settingsSection("harnesses")).toBe("agents");
    expect(settingsSection("engine")).toBe("diagnostics");
    expect(settingsSection("capabilities")).toBe("mcp");
    expect(settingsSection("skills")).toBe("skills");
    expect(settingsSection("advanced")).toBe("diagnostics");
    expect(settingsSection("usage")).toBe("usage");
    expect(settingsSection("orchestration")).toBe("orchestration");
    expect(settingsSection("voice")).toBe("voice");
    expect(settingsSection("no-such-page")).toBe("general");
    expect(settingsSection(null)).toBeNull();
  });
});
