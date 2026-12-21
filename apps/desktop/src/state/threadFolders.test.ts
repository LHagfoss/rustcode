import { expect, test } from "bun:test";
import type { SessionSummary } from "../acp/types";
import {
  dropInGroup,
  fileThreads,
  folderGroups,
  groupSections,
  moveGroup,
  projectFoldersForThreads,
  repositoryFolders,
} from "./threadFolders";

test("custom filing keeps workspaces intact and unfiles members when their folder goes away", () => {
  const items = [
    { id: "a", cwd: "/one" },
    { id: "b", cwd: "/two" },
    { id: "new", cwd: "/one" },
  ] as SessionSummary[];
  const folders = fileThreads(
    [
      { key: "launch", label: "Launch", ids: [] },
      { key: "unassigned", label: "Unassigned", ids: [] },
    ],
    "launch",
    ["b", "a"],
  );
  expect(folderGroups(folders, items).map((g) => g.items.map((t) => t.cwd))).toEqual([
    ["/two", "/one"],
    ["/one"],
  ]);
  expect(folderGroups(folders, items, false).map((g) => g.items.map((t) => t.id))).toEqual([
    ["a", "b"],
    ["new"],
  ]);
  expect(folderGroups([...folders].reverse(), items)).toEqual(folderGroups(folders, items));
  expect(folderGroups(folders.slice(1), items)[0]?.items).toEqual(items);
});

test("one pin carries the active members of a group without duplicating them", () => {
  const members = ["a", "b", "c", "d"].map((id) => ({ id })) as SessionSummary[];
  const folders = [
    { key: "launch", label: "Launch", ids: ["b", "a", "hidden"] },
    { key: "unassigned", label: "Unassigned", ids: [] },
  ];
  const result = groupSections(folders, members.slice(1, 3), [members[0]!, members[3]!], true);
  expect(result.pinned.map((g) => g.items.map((t) => t.id))).toEqual([["b", "a"], ["d"]]);
  expect(result.active.map((g) => g.items.map((t) => t.id))).toEqual([["c"]]);
  expect(folders[0]?.ids).toEqual(["b", "a", "hidden"]);
});

test("inserting beside a visible member keeps hidden members and heading order", () => {
  const folders = [
    { key: "one", label: "One", ids: ["a", "hidden", "b"] },
    { key: "two", label: "Two", ids: ["c", "d"] },
    { key: "unassigned", label: "Unassigned", ids: [] },
  ];
  const moved = dropInGroup(folders, "one", "c", ["a", "b"], 1);
  expect(moved.map((f) => f.ids)).toEqual([["a", "hidden", "c", "b"], ["d"], []]);
  expect(moveGroup(moved, ["one", "two"], "two", 0).map((f) => f.key)).toEqual(["two", "one", "unassigned"]);
});

test("sorted folders appear at their first member between runs of loose threads", () => {
  const items = ["first", "a", "middle", "b", "last"].map((id) => ({ id })) as SessionSummary[];
  const folders = [{ key: "folder-one", label: "One", ids: ["b", "a"] }];
  const rows = groupSections(folders, items, [], false).active;
  expect(rows.map((g) => g.items.map((t) => t.id))).toEqual([["first"], ["a", "b"], ["middle", "last"]]);
  expect(new Set(rows.map((g) => g.runKey ?? g.key)).size).toBe(rows.length);
  expect(groupSections(folders, items, [], true).active[0]?.key).toBe("folder-one");
});

test("a folder can be dragged between loose threads in manual order", () => {
  const items = ["a", "b", "c"].map((id) => ({ id })) as SessionSummary[];
  const folders = moveGroup([{ key: "one", label: "One", ids: ["c"] }], ["one", "row:a", "row:b"], "one", 1);
  expect(groupSections(folders, items, [], true).active.map((g) => g.items.map((t) => t.id))).toEqual([
    ["a"],
    ["c"],
    ["b"],
  ]);
});

test("repository import preserves manual moves and loose threads across repeated imports", () => {
  const items = [
    { id: "grouped", cwd: "/repo" },
    { id: "project", cwd: "/checkout", worktree: { repo: "/repo" } },
    { id: "loose", cwd: "/repo" },
    { id: "other", cwd: "/other" },
    { id: "none" },
  ] as SessionSummary[];
  const folders = [
    { key: "folder-a", label: "Research", ids: ["grouped", "other"] },
    { key: "unassigned", label: "Unassigned", ids: ["loose", "project"], looseIds: ["loose"] },
  ];
  const migrated = repositoryFolders(folders, items);
  expect(migrated).toHaveLength(3);
  expect(migrated[0]).toEqual(folders[0]!);
  expect(migrated[1]?.ids).toEqual(["loose"]);
  expect(migrated[2]).toMatchObject({ label: "repo", defaultCwd: "/repo", ids: ["project"] });
  expect(repositoryFolders(migrated, items)).toEqual(migrated);
  const remote = { id: "remote", cwd: "/other/repo", host: "remote" } as SessionSummary;
  const effective = projectFoldersForThreads(migrated, [remote]);
  expect(effective[2]?.ids).toEqual(["remote", "project"]);
  for (const manual of [true, false]) {
    const rows = groupSections(migrated, items, [], manual);
    expect(rows.active.flatMap((g) => g.items.map((t) => t.id)).sort()).toEqual(
      items.map((t) => t.id).sort(),
    );
  }
});

test("repository import reuses matching folders and disambiguates a conflicting default", () => {
  const existing = [
    { key: "a", label: "App", defaultCwd: "/else", ids: [] },
    { key: "b", label: "Docs", ids: [] },
  ];
  const items = [
    { id: "x", cwd: "/app" },
    { id: "y", cwd: "/docs" },
  ] as SessionSummary[];
  const result = repositoryFolders(existing, items);
  expect(result[1]?.ids).toEqual(["y"]);
  expect(result[2]).toMatchObject({ label: "app (2)", ids: ["x"] });
});

test("unfiled rows follow their repository while explicit moves and loose rows win", () => {
  const folders = [
    { key: "rc", label: "RustCode", ids: [] },
    { key: "dots", label: "Dots", ids: ["moved"], defaultCwd: "/discord-dots" },
    { key: "unassigned", label: "Unassigned", ids: ["loose"] },
  ];
  const rows = [
    { id: "new", cwd: "/remote/rustcode" },
    { id: "work", cwd: "/checkout", worktree: { repo: "/discord-dots" } },
    { id: "moved", cwd: "/rustcode" },
    { id: "loose", cwd: "/rustcode" },
  ] as SessionSummary[];
  expect(projectFoldersForThreads(folders, rows).map((f) => f.ids)).toEqual([
    ["new"],
    ["work", "moved"],
    ["loose"],
  ]);
  expect(
    projectFoldersForThreads([...folders, { key: "other", label: "rustcode", ids: [] }], rows)[0]?.ids,
  ).toEqual([]);
  expect(folders[0]?.ids).toEqual([]);
});
