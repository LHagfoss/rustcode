import { describe, expect, test } from "bun:test";
import { APP_COMMANDS, type AppCommand } from "../lib/keys";
import { filterShortcuts, matchesShortcutQuery, normalizeQuery } from "./shortcutFilter";

const palette = APP_COMMANDS.find((command) => command.id === "command-palette") as AppCommand;

const find = (query: string, platform: "mac" | "windows" | "linux" = "mac") =>
  filterShortcuts(APP_COMMANDS, query, platform).map((command) => command.id);

describe("shortcut filter", () => {
  test("an empty or blank query keeps every command", () => {
    expect(find("")).toHaveLength(APP_COMMANDS.length);
    expect(filterShortcuts(APP_COMMANDS, "   ", "mac")).toHaveLength(APP_COMMANDS.length);
  });

  test("matches by command name", () => {
    expect(find("palette")).toEqual(["command-palette"]);
    expect(find("NEW THREAD")).toContain("new-thread");
  });

  test("matches a key written the way the app draws it", () => {
    expect(matchesShortcutQuery(palette, "⌘K", "mac")).toBe(true);
    expect(matchesShortcutQuery(palette, "⌘k", "mac")).toBe(true);
    expect(matchesShortcutQuery(palette, "cmd k", "mac")).toBe(true);
    expect(matchesShortcutQuery(palette, "command k", "mac")).toBe(true);
    expect(matchesShortcutQuery(palette, "mod+k", "mac")).toBe(true);
    expect(matchesShortcutQuery(palette, "Ctrl+K", "windows")).toBe(true);
  });

  test("matches a key regardless of the platform it is typed on", () => {
    expect(matchesShortcutQuery(palette, "cmd k", "windows")).toBe(true);
    expect(matchesShortcutQuery(palette, "ctrl k", "mac")).toBe(true);
  });

  test("a different key or command does not match", () => {
    expect(matchesShortcutQuery(palette, "⌘U", "mac")).toBe(false);
    expect(matchesShortcutQuery(palette, "settle")).toBe(false);
  });

  test("a modifier word alone finds every command with it", () => {
    const ids = find("shift");
    expect(ids.length).toBeGreaterThan(1);
    expect(ids).toContain("new-thread-default");
    expect(ids).not.toContain("new-thread");
  });

  test("the Keyboard page finds a composer shortcut by its name and by its key", () => {
    const keyboard = APP_COMMANDS.filter((command) => command.remappable);
    expect(filterShortcuts(keyboard, "model picker").map((command) => command.id)).toEqual([
      "toggle-model-picker",
    ]);
    expect(filterShortcuts(keyboard, "dictate").map((command) => command.id)).toEqual(["dictate"]);
    expect(filterShortcuts(keyboard, "⌘⇧D", "mac").map((command) => command.id)).toEqual(["dictate"]);
  });

  test("symbols and words normalize to the same text", () => {
    expect(normalizeQuery("⌘⇧O")).toBe("cmd shift o");
    expect(normalizeQuery("Ctrl + Shift + o")).toBe("ctrl shift o");
    expect(normalizeQuery("  cmd   k ")).toBe("cmd k");
  });
});
