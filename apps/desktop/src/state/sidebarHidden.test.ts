import { describe, expect, test } from "bun:test";
import type { Link } from "./orchestration";
import { availableOffline, folderKeyOf } from "./sidebarHidden";
import { isShownOn, shownHere, type Visibility } from "./threadVisibility";

const HERE = "gw-here";
const nothing: Visibility = { self: HERE, hiddenMachines: [], shown: [], hidden: [], folders: [] };
const rows = [
  { id: "a", cwd: "/home/lucas/code/app" },
  { id: "gw-b/b", host: "gw-b", cwd: "/srv/app" },
  { id: "c", cwd: "/home/lucas/code/site" },
];
const ids = (list: readonly { id: string }[]) => list.map((row) => row.id);
const listed = (v: Partial<Visibility>, list: Parameters<typeof shownHere>[0] = rows, links: Link[] = []) =>
  ids(shownHere(list, { ...nothing, ...v }, links, folderKeyOf));

describe("the threads a computer lists", () => {
  test("include every machine unless explicitly hidden", () => {
    expect(listed({})).toEqual(["a", "gw-b/b", "c"]);
    expect(listed({ hiddenMachines: ["gw-b"] })).toEqual(["a", "c"]);
    expect(listed({ hiddenMachines: ["gw-other"] })).toEqual(["a", "gw-b/b", "c"]);
  });

  test("follow each thread's own mark for this computer", () => {
    const marked: Parameters<typeof shownHere>[0] = [
      { ...rows[0]!, shownOn: { [HERE]: false } },
      { ...rows[1]!, shownOn: { [HERE]: true } },
      { ...rows[2]!, shownOn: { "gw-b": false } },
    ];
    expect(listed({ hiddenMachines: ["gw-b"] }, marked)).toEqual(["gw-b/b", "c"]);
  });

  test("a mark hides one thread of a machine listed whole", () => {
    const marked = [{ ...rows[1]!, shownOn: { [HERE]: false } }];
    expect(listed({}, marked)).toEqual([]);
  });

  test("a choice still waiting for the thread's machine wins over its mark", () => {
    const shown = [{ ...rows[1]!, shownOn: { [HERE]: true } }];
    expect(listed({ hidden: ["gw-b/b"] }, shown)).toEqual([]);
    expect(listed({ shown: ["gw-b/b"] })).toEqual(["a", "gw-b/b", "c"]);
  });

  test("leave out a hidden folder, but not a thread in it shown by name", () => {
    expect(listed({ folders: ["all:app"] })).toEqual(["c"]);
    expect(listed({ folders: ["name:app"] })).toEqual(["gw-b/b", "c"]);
    expect(listed({ folders: ["remote:gw-b:app"] })).toEqual(["a", "c"]);
    expect(listed({ folders: ["name:app", "remote:gw-b:app"] })).toEqual(["c"]);
    expect(listed({ folders: ["name:app", "remote:gw-b:app"], shown: ["a"] })).toEqual(["a", "c"]);
  });

  test("bring a listed thread's delegate from another machine", () => {
    const delegate = { id: "gw-b/d", host: "gw-b", cwd: "/srv/app", parent: { id: "a" } } as never;
    expect(listed({ hiddenMachines: ["gw-b"] }, [rows[0]!, delegate])).toEqual(["a", "gw-b/d"]);
    expect(listed({ hiddenMachines: ["gw-b"], hidden: ["a"] }, [rows[0]!, delegate])).toEqual([]);
    expect(listed({ hidden: ["gw-b/d"] }, [rows[0]!, delegate])).toEqual(["a"]);
  });

  test("do not hang on threads that name each other as parent", () => {
    const loop = [
      { id: "gw-b/x", host: "gw-b", cwd: "", parent: { id: "gw-b/y" } },
      { id: "gw-b/y", host: "gw-b", cwd: "", parent: { id: "gw-b/x" } },
    ] as never;
    expect(listed({ hiddenMachines: ["gw-b"] }, loop)).toEqual([]);
  });
});

test("another computer defaults to showing a thread unless explicitly hidden", () => {
  expect(isShownOn({}, HERE)).toBe(true);
  expect(isShownOn({}, "gw-b")).toBe(true);
  expect(isShownOn({ shownOn: { "gw-b": false } }, "gw-b")).toBe(false);
  expect(isShownOn({ shownOn: { "gw-b": true } }, "gw-b")).toBe(true);
});

test("a worktree is filed under its repository's folder", () => {
  expect(folderKeyOf({ cwd: "/wt/app-feature", worktree: { repo: "/code/app" } as never })).toBe("name:app");
});

test("offline lists keep copies, never a title alone, and respect local exceptions", () => {
  const rows = ["open", "disk", "cache", "title", "hidden"].map((id) => ({
    id: `mac/${id}`,
    host: "mac",
    cwd: "/repo",
  }));
  const live = { id: "linux/live", host: "linux", cwd: "/repo" };
  const local = { id: "local", cwd: "/repo" };
  const list = [...rows, live, local];
  const visible = (away: Set<string>) =>
    availableOffline(
      list,
      away,
      { mac: new Set(["mac/disk", "mac/hidden"]) },
      ["mac/hidden"],
      new Set(["mac/cache"]),
      (key) => key === "mac/open",
    );
  expect(visible(new Set(["mac"]))).toEqual([...rows.slice(0, 3), live, local]);
  expect(visible(new Set())).toBe(list);
});
