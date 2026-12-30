import { expect, test } from "bun:test";
import type { SessionSummary } from "../acp/types";
import { changeFolder } from "./changeFolder";
import { arrangeFolders, type FolderSection } from "./folderShelves";
import {
  automaticFolder,
  dropInGroup,
  fileThreads,
  folderGroups,
  groupRelatedThread,
  groupSections,
  moveGroup,
  projectFoldersForThreads,
  readFolders,
  repositoryFolders,
  saveFolders,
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

const customOnly = [
  { key: "folder-a", label: "Launch", ids: ["a", "b"] },
  { key: "folder-b", label: "Website", ids: ["c"] },
];

test("dropping into implicit Threads preserves order and marks only the dropped thread loose", () => {
  const moved = dropInGroup(customOnly, "unassigned", "a", ["first", "last"], 1);
  expect(moved.map((f) => f.ids)).toEqual([["b"], ["c"], ["first", "a", "last"]]);
  expect(moved[2]?.looseIds).toEqual(["a"]);
  expect(fileThreads(moved, "unassigned", ["b"]).map((f) => f.ids)).toEqual([
    [],
    ["c"],
    ["b", "first", "a", "last"],
  ]);
  expect(dropInGroup(customOnly, "missing", "a", [], 0)).toBe(customOnly);
  expect(fileThreads(customOnly, "missing", ["a"])).toBe(customOnly);
});

test("Remove from folder saves the default loose group when only custom folders were stored", () => {
  const original = readFolders();
  try {
    saveFolders(customOnly);
    expect(changeFolder("move", "Unassigned", ["a", "c"])).toBeUndefined();
    const moved = readFolders();
    expect(moved.map((f) => f.ids)).toEqual([["b"], [], ["a", "c"]]);
    expect(moved[2]).toMatchObject({ key: "unassigned", label: "Unassigned", looseIds: ["a", "c"] });
  } finally {
    saveFolders(original);
  }
});

test("sorting keeps folders above a single run of loose threads", () => {
  const items = ["first", "a", "middle", "b", "last"].map((id) => ({ id })) as SessionSummary[];
  const folders = [{ key: "folder-one", label: "One", ids: ["b", "a"] }];
  const rows = groupSections(folders, items, [], false).active;
  expect(rows.map((g) => g.items.map((t) => t.id))).toEqual([
    ["a", "b"],
    ["first", "middle", "last"],
  ]);
  expect(new Set(rows.map((g) => g.key)).size).toBe(rows.length);
  expect(groupSections(folders, items, [], true).active[0]?.key).toBe("folder-one");
});

test("legacy loose positions cannot split the folder section in manual order", () => {
  const items = ["a", "b", "c"].map((id) => ({ id })) as SessionSummary[];
  const folders = moveGroup([{ key: "one", label: "One", ids: ["c"] }], ["one", "row:a", "row:b"], "one", 1);
  expect(groupSections(folders, items, [], true).active.map((g) => g.items.map((t) => t.id))).toEqual([
    ["c"],
    ["a", "b"],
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

test("drafts prefer a unique exact project and resolve worktrees on the chosen host", () => {
  const folders = [
    { key: "a", label: "App", ids: [] },
    { key: "b", label: "Client", defaultCwd: "/src/app", ids: [] },
  ];
  const draft = {
    sessions: [
      { id: "work", cwd: "/checkout", host: "remote", worktree: { repo: "/src/app" } },
    ] as SessionSummary[],
    projectCwd: "/checkout",
    newThreadHost: "remote",
  };
  expect(automaticFolder(folders, draft)?.key).toBe("b");
  expect(automaticFolder(folders, { ...draft, newThreadHost: "" })).toBeUndefined();
  expect(
    automaticFolder([...folders, { key: "c", label: "Duplicate", defaultCwd: "/src/app", ids: [] }], draft),
  ).toBeUndefined();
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

test("dragging a selection preserves its order and keeps hidden members in place", () => {
  const folders = [
    { key: "a", label: "One", ids: ["x", "y"] },
    { key: "b", label: "Two", ids: ["first", "hidden", "last"] },
  ];
  const moved = dropInGroup(folders, "b", ["x", "y"], ["first", "last"], 1);
  expect(moved.map((f) => f.ids)).toEqual([[], ["first", "hidden", "x", "y", "last"]]);
  const loose = dropInGroup(moved, "unassigned", ["x", "y"], ["z"], 0);
  expect(loose.at(-1)).toMatchObject({ ids: ["x", "y", "z"], looseIds: ["x", "y"] });
});

test("settled and sleeping folders keep their order and only collect their own rows", () => {
  const folders = [
    { key: "a", label: "One", ids: ["x", "y"], shelf: { ids: ["x", "y"] } },
    { key: "b", label: "Two", ids: [], shelf: { ids: [], until: 30 } },
    { key: "c", label: "Three", ids: [] },
  ];
  const rows = (ids: string[]) => ids.map((id) => ({ id, cwd: "/repo" }));
  const settled: FolderSection = { id: "settled", items: rows(["old", "y", "x"]) };
  const sleeping: FolderSection = { id: "snoozed", items: [] };
  const active: FolderSection = { id: "threads", items: [] };
  const sections = [active, settled, sleeping, { id: "pinned" as const, items: [] }];
  expect(arrangeFolders(folders, sections, true, 10)).toEqual([]);
  expect(settled.projects?.[0]?.items).toEqual(rows(["x", "y"]));
  expect(settled.items).toEqual(rows(["old"]));
  expect(sleeping.projects?.[0]?.key).toBe("b");
  expect(active.projects?.map((f) => f.key)).toEqual(["c", "unassigned"]);
  active.items = rows(["x"]);
  expect(arrangeFolders(folders, sections, true, 30)).toEqual(["a", "b"]);
  expect(active.projects?.map((f) => f.key)).toEqual(["a", "b", "c", "unassigned"]);
});

test("a manual move or automatic project match brings an empty settled folder back in place", () => {
  const folders = [
    ...customOnly,
    { key: "empty", label: "Empty", defaultCwd: "/repo", ids: [], shelf: { ids: [] } },
  ];
  const moved = fileThreads(folders, "empty", ["a"]);
  expect(moved[2]?.shelf).toBeUndefined();
  expect(moved[2]?.ids).toEqual(["a"]);
  const active: FolderSection = { id: "threads", items: [{ id: "new", cwd: "/repo" }] };
  expect(arrangeFolders(folders, [active, { id: "pinned", items: [] }], true, 0)).toEqual(["empty"]);
  expect(active.projects?.[2]?.items[0]?.id).toBe("new");
});

test("inline groups keep member order and split parked threads without auto-filing project matches", () => {
  const folders = [{ key: "launch", label: "Launch", ids: ["x", "y", "z", "w"] }];
  const rows = (...ids: string[]) => ids.map((id) => ({ id, cwd: "/Launch" }));
  const active: FolderSection = { id: "threads", items: rows("new", "z", "x") };
  const settled: FolderSection = { id: "settled", items: rows("y", "other") };
  const sleeping: FolderSection = { id: "snoozed", items: rows("w") };
  arrangeFolders(folders, [active, settled, sleeping, { id: "pinned", items: [] }], false, 0, true);
  expect(active.projects?.map((g) => g.items)).toEqual([rows("x", "z"), rows("new")]);
  expect(settled.projects?.[0]).toMatchObject({ key: "launch", parked: "settled", items: rows("y") });
  expect(sleeping.projects?.[0]).toMatchObject({ key: "launch", parked: "snoozed", items: rows("w") });
  expect(settled.items).toEqual(rows("other"));
  expect(folders[0]?.ids).toEqual(["x", "y", "z", "w"]);
});

test("related threads share a group across hosts and never reclaim a removed thread", () => {
  const original = readFolders();
  try {
    saveFolders([{ key: "other", label: "Launch", ids: ["unrelated"] }]);
    const source = { id: "a", title: "Launch" };
    groupRelatedThread(source, "b");
    groupRelatedThread(source, "remote/c");
    groupRelatedThread({ ...source, parent: "root" }, "delegate");
    groupRelatedThread({ ...source, parent: { relationship: "side_chat" } }, "side");
    expect(readFolders()[0]).toMatchObject({ label: "Launch (2)", ids: ["a", "b", "remote/c"] });
    saveFolders(fileThreads(readFolders(), "unassigned", ["b"]));
    groupRelatedThread(source, "b");
    groupRelatedThread({ id: "remote/c", parent: { relationship: "fork" } }, "fork");
    expect(readFolders()[0]?.ids).toEqual(["a", "remote/c", "fork"]);
  } finally {
    saveFolders(original);
  }
});

test("only automatic headings disappear for a single active member and the main returns first", () => {
  const key = "folder-auto-1";
  const groups = [
    { key, label: "Fork", ids: ["a", "b"] },
    { key: "folder-2", label: "Manual", ids: ["c"] },
  ];
  const arrange = (ids: string[]) => {
    const active: FolderSection = { id: "threads", items: ids.map((id) => ({ id, cwd: "/repo" })) };
    arrangeFolders(
      groups,
      [active, { id: "pinned", items: [] }, { id: "snoozed", items: [] }, { id: "settled", items: [] }],
      true,
      0,
      true,
      { [key]: "b" },
    );
    return active.projects!;
  };
  const single = arrange(["a", "c"]);
  expect(single[0]?.single).toBe(true);
  expect(single[1]?.single).toBeUndefined();
  const restored = arrange(["a", "b", "c"])[0]!;
  expect(restored.single).toBeUndefined();
  expect(restored.items.map((t) => t.id)).toEqual(["b", "a"]);
  expect(groups[0]?.ids).toEqual(["a", "b"]);
});
