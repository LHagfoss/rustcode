import { describe, expect, test } from "bun:test";
import {
  allowAgentRename,
  parseRename,
  RENAME_PROMPT,
  renameDisplay,
  renamePrompt,
  takeAgentRename,
} from "./renameCommand";

describe("/rename", () => {
  test("a bare /rename asks the agent; one with a name renames at once", () => {
    expect(parseRename("/rename")).toEqual({});
    expect(parseRename("  /rename  ")).toEqual({});
    expect(parseRename("/rename Fix the login page")).toEqual({ title: "Fix the login page" });
    expect(parseRename("/renamed")).toBeNull();
    expect(parseRename("please /rename")).toBeNull();
  });

  test("the command stays short while its instruction is delivered", () => {
    expect(renamePrompt("/rename")).toBe(RENAME_PROMPT);
    expect(renameDisplay(RENAME_PROMPT)).toBe("/rename");
    expect(renamePrompt("hello")).toBe("hello");
  });

  test("the agent's title answers a /rename once, and only for a while", () => {
    expect(takeAgentRename("t1")).toBe(false);
    allowAgentRename("t1", 0);
    expect(takeAgentRename("t1", 1_000)).toBe(true);
    expect(takeAgentRename("t1", 2_000)).toBe(false);
    allowAgentRename("t2", 0);
    expect(takeAgentRename("t2", 60 * 60_000)).toBe(false);
  });
});
