import { describe, expect, test } from "bun:test";
import type { SessionSummary } from "../acp/types";
import { SEARCH_LIMIT, searchSessions } from "./sidebarSearch";

const session = (id: string, title: string, rest: Partial<SessionSummary> = {}) =>
  ({ id, title, cwd: "/code/rustcode", updatedAt: 0, ...rest }) as SessionSummary;

const ids = (found: SessionSummary[]) => found.map((s) => s.id);

describe("the sidebar's search", () => {
  const sessions = [
    session("a", "Fix the composer", { updatedAt: 1 }),
    session("b", "Composer polish", { updatedAt: 3, cwd: "/code/website" }),
    session("c", "Run the tests", { updatedAt: 2 }),
  ];

  test("an empty query lists nothing", () => {
    expect(searchSessions(sessions, "  ")).toEqual([]);
  });

  test("every word must be in the title or the project, newest first", () => {
    expect(ids(searchSessions(sessions, "composer"))).toEqual(["b", "a"]);
    expect(ids(searchSessions(sessions, "RUSTCODE composer"))).toEqual(["a"]);
  });

  test("threads where it was said come after the ones it names", () => {
    expect(ids(searchSessions(sessions, "composer", new Set(["c", "a"])))).toEqual(["b", "a", "c"]);
  });

  test("a long list is cut", () => {
    const many = Array.from({ length: SEARCH_LIMIT + 5 }, (_, i) => session(`t${i}`, "same"));
    expect(searchSessions(many, "same")).toHaveLength(SEARCH_LIMIT);
  });
});
