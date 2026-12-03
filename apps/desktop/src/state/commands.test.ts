import { describe, expect, test } from "bun:test";
import type { SlashCommand } from "../acp/types";
import {
  COMMANDS_PER_HARNESS_MAX,
  HARNESS_COMMANDS_MAX,
  type HarnessCommands,
  menuCommands,
  parseHarnessCommands,
  rememberCommands,
  serializeHarnessCommands,
  withSkills,
} from "./commands";
import { RENAME_COMMAND } from "./renameCommand";

const command = (name: string, action = "execute", description = ""): SlashCommand => ({
  name,
  description: description || `${name} description`,
  takesArguments: false,
  report: false,
  action,
});

const BASE = [
  command("/status"),
  command("/model", "model_picker"),
  command("/clear", "new_session"),
  command("/compact"),
];

const names = (list: SlashCommand[]) => list.map((c) => c.name);

describe("the slash-command menu of a thread without a session", () => {
  test("the engine's catalog is the built-in harness's menu before any session", () => {
    expect(names(menuCommands({ base: BASE, builtin: true }))).toEqual([
      "/status",
      "/model",
      "/clear",
      "/compact",
      "/rename",
    ]);
  });

  test("a harness's last list sits over the catalog by name, and adds what it has", () => {
    const seen = [command("/compact", "execute", "Compact Claude's history"), command("/review")];
    const menu = menuCommands({ base: BASE, seen, builtin: true });
    expect(names(menu)).toEqual(["/status", "/model", "/clear", "/compact", "/review", "/rename"]);
    expect(menu.find((c) => c.name === "/compact")?.description).toBe("Compact Claude's history");
  });

  test("another harness gets only the commands the app answers itself", () => {
    // `/status` and `/compact` are prompts to the harness there, which has advisory commands of
    // its own; `/model` and `/clear` never reach it.
    expect(names(menuCommands({ base: BASE, builtin: false }))).toEqual(["/model", "/clear", "/rename"]);
    const seen = [command("/compact"), command("/review")];
    expect(names(menuCommands({ base: BASE, seen, builtin: false }))).toEqual([
      "/model",
      "/clear",
      "/compact",
      "/review",
      "/rename",
    ]);
  });

  test("a harness's list moves to the most recent end and the map stays bounded", () => {
    let all: HarnessCommands = {};
    for (let i = 0; i < HARNESS_COMMANDS_MAX + 3; i++) all = rememberCommands(all, `h${i}`, [command("/a")]);
    const ids = Object.keys(all);
    expect(ids.length).toBe(HARNESS_COMMANDS_MAX);
    // The first three fell off, the newest is last.
    expect(ids[0]).toBe("h3");
    expect(ids[ids.length - 1]).toBe(`h${HARNESS_COMMANDS_MAX + 2}`);
    // Updating one that is already known moves it up instead of adding a second entry.
    all = rememberCommands(all, "h3", [command("/b")]);
    expect(Object.keys(all).at(-1)).toBe("h3");
    expect(names(all.h3 ?? [])).toEqual(["/b"]);
  });

  test("a list longer than the bound is trimmed", () => {
    const many = Array.from({ length: COMMANDS_PER_HARNESS_MAX + 5 }, (_, i) => command(`/c${i}`));
    const all = rememberCommands({}, "rustcode", many);
    expect(all.rustcode?.length).toBe(COMMANDS_PER_HARNESS_MAX);
  });

  test("the engine's skills join a harness's own list, and one it already has stays its own", () => {
    const own = [command("/compact"), command("/review", "execute", "Claude's review")];
    const base = [
      command("/status"),
      command("/release-automation", "skill", "Cut a release"),
      command("/review", "skill", "RustCode's review"),
    ];
    const merged = withSkills(own, base);
    expect(names(merged)).toEqual(["/compact", "/review", "/release-automation", "/rename"]);
    // A command the engine answers itself is not a skill and does not cross over.
    expect(names(merged)).not.toContain("/status");
    expect(merged.find((c) => c.name === "/review")?.description).toBe("Claude's review");
    // The same list in gives the same list out, so a re-render keeps the reference.
    expect(withSkills(own, [])).toBe(withSkills(own, []));
  });

  test("a skill a harness advertises itself is still a skill here", () => {
    const base = [command("/release-automation", "skill", "Cut a release in one pass")];
    const advertised: SlashCommand[] = [
      {
        name: "/release-automation",
        description: "",
        takesArguments: false,
        report: false,
        action: "execute",
      },
      {
        name: "/skill:release-automation",
        description: "",
        takesArguments: false,
        report: false,
        action: "execute",
      },
    ];
    for (const own of advertised) {
      const menu = withSkills([own], base);
      expect(menu[0]?.action).toBe("skill");
      expect(menu[0]?.takesArguments).toBe(true);
      expect(menu[0]?.description).toBe("Cut a release in one pass");
      expect(names(menu)).toEqual([own.name, "/rename"]);
    }
    const seen = menuCommands({ base, seen: advertised, builtin: false });
    expect(seen.map((c) => c.action)).toEqual(["skill", "skill", "execute"]);
    expect(names(seen)).toEqual(["/release-automation", "/skill:release-automation", "/rename"]);
    expect(menuCommands({ base, seen: advertised, builtin: false })[0]).toBe(seen[0]);
    expect(withSkills([advertised[0]!], base)[0]).toBe(withSkills([advertised[0]!], base)[0]);
  });

  test("/rename is the app's, over a harness's own", () => {
    const own = [command("/rename", "execute", "Claude's rename"), command("/compact")];
    const menu = withSkills(own, []);
    expect(names(menu)).toEqual(["/compact", "/rename"]);
    expect(menu.find((c) => c.name === "/rename")?.description).toBe(RENAME_COMMAND.description);
  });

  test("stored lists are read back, and malformed ones are dropped", () => {
    const stored = serializeHarnessCommands({ rustcode: [command("/status")] });
    expect(names(parseHarnessCommands(stored).rustcode ?? [])).toEqual(["/status"]);
    expect(parseHarnessCommands(null)).toEqual({});
    expect(parseHarnessCommands("not json")).toEqual({});
    expect(parseHarnessCommands('{"rustcode":[{"description":"no name"}]}')).toEqual({});
    expect(parseHarnessCommands('{"rustcode":[{"name":"status"}]}').rustcode).toEqual([
      {
        name: "/status",
        description: "",
        takesArguments: false,
        report: false,
        action: "execute",
      },
    ]);
  });
});
