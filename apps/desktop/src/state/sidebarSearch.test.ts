import { describe, expect, test } from "bun:test";
import type { SessionSummary } from "../acp/types";
import { contentHitsFor, NO_HITS, rememberSearch, SEARCH_LIMIT, searchSessions } from "./sidebarSearch";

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

  test("a match on no thread lists nothing", () => {
    expect(searchSessions(sessions, "nothing here")).toEqual([]);
  });

  test("every word must be in the title or the project, newest first", () => {
    expect(ids(searchSessions(sessions, "composer"))).toEqual(["b", "a"]);
    expect(ids(searchSessions(sessions, "RUSTCODE composer"))).toEqual(["a"]);
  });

  test("threads where it was said come after the ones it names", () => {
    expect(ids(searchSessions(sessions, "composer", new Set(["c", "a"])))).toEqual(["b", "a", "c"]);
  });

  test("a broad query stops at the limit, newest first", () => {
    const many = Array.from({ length: 500 }, (_, i) =>
      session(`t${i}`, `Project thread ${i}`, { updatedAt: i }),
    );
    const found = searchSessions(many, "project");
    expect(found).toHaveLength(SEARCH_LIMIT);
    expect(ids(found)[0]).toBe("t499");
    expect(ids(found).at(-1)).toBe("t450");
  });

  test("a thread both named and said is listed once, among the named", () => {
    expect(ids(searchSessions(sessions, "composer", new Set(["a", "c"])))).toEqual(["b", "a", "c"]);
  });
});

describe("the content hits a search shows", () => {
  const hits = new Set(["a", "c"]);

  test("are used for the words the engine answered", () => {
    expect(contentHitsFor({ query: "composer", ids: hits }, "composer")).toBe(hits);
  });

  test("are dropped once the words move on", () => {
    expect(contentHitsFor({ query: "composer", ids: hits }, "compose")).toBe(NO_HITS);
    expect(contentHitsFor({ query: "composer", ids: hits }, "composer polish")).toBe(NO_HITS);
  });

  test("are never shown before an answer arrives", () => {
    expect(contentHitsFor({ query: "", ids: NO_HITS }, "composer")).toBe(NO_HITS);
  });

  test("a slow answer to abandoned words cannot widen the list", () => {
    const sessions = [session("a", "Fix the composer"), session("b", "Run the tests")];
    const stale = { query: "tests", ids: new Set(["b"]) };
    expect(ids(searchSessions(sessions, "composer", contentHitsFor(stale, "composer")))).toEqual(["a"]);
    expect(ids(searchSessions(sessions, "tests", contentHitsFor(stale, "tests")))).toEqual(["b"]);
  });
});

test("recent searches keep five distinct queries in most recently opened order", () => {
  const history = ["one", "two", "three", "four", "five"];
  expect(rememberSearch(history, "  TWO ")).toEqual(["TWO", "one", "three", "four", "five"]);
  expect(rememberSearch(history, "six")).toEqual(["six", "one", "two", "three", "four"]);
  expect(rememberSearch(history, " ")).toBe(history);
});
