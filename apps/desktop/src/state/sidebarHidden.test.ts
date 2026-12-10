import { describe, expect, test } from "bun:test";
import type { Link } from "./orchestration";
import { folderKeyOf } from "./sidebarHidden";
import { isShownOn, shownHere, type Visibility } from "./threadVisibility";

const HERE = "gw-here";
const nothing: Visibility = { self: HERE, machines: [], shown: [], hidden: [], folders: [] };
const rows = [
  { id: "a", cwd: "/home/lucas/code/app" },
  { id: "gw-b/b", host: "gw-b", cwd: "/srv/app" },
  { id: "c", cwd: "/home/lucas/code/site" },
];
const ids = (list: readonly { id: string }[]) => list.map((row) => row.id);
const listed = (v: Partial<Visibility>, list: Parameters<typeof shownHere>[0] = rows, links: Link[] = []) =>
  ids(shownHere(list, { ...nothing, ...v }, links, folderKeyOf));

describe("the threads a computer lists", () => {
  test("are the ones that run on it, until a machine's are asked for", () => {
    expect(listed({})).toEqual(["a", "c"]);
    expect(listed({ machines: ["gw-b"] })).toEqual(["a", "gw-b/b", "c"]);
    expect(listed({ machines: ["gw-other"] })).toEqual(["a", "c"]);
  });

  test("follow each thread's own mark for this computer", () => {
    const marked: Parameters<typeof shownHere>[0] = [
      { ...rows[0]!, shownOn: { [HERE]: false } },
      { ...rows[1]!, shownOn: { [HERE]: true } },
      { ...rows[2]!, shownOn: { "gw-b": false } },
    ];
    expect(listed({}, marked)).toEqual(["gw-b/b", "c"]);
  });

  test("a mark hides one thread of a machine listed whole", () => {
    const marked = [{ ...rows[1]!, shownOn: { [HERE]: false } }];
    expect(listed({ machines: ["gw-b"] }, marked)).toEqual([]);
  });

  test("a choice still waiting for the thread's machine wins over its mark", () => {
    const shown = [{ ...rows[1]!, shownOn: { [HERE]: true } }];
    expect(listed({ hidden: ["gw-b/b"] }, shown)).toEqual([]);
    expect(listed({ shown: ["gw-b/b"] })).toEqual(["a", "gw-b/b", "c"]);
  });

  test("leave out a hidden folder, but not a thread in it shown by name", () => {
    expect(listed({ folders: ["name:app"], machines: ["gw-b"] })).toEqual(["c"]);
    expect(listed({ folders: ["name:app"], shown: ["a"] })).toEqual(["a", "c"]);
  });

  test("bring a listed thread's delegate from another machine", () => {
    const delegate = { id: "gw-b/d", host: "gw-b", cwd: "/srv/app", parent: { id: "a" } } as never;
    expect(listed({}, [rows[0]!, delegate])).toEqual(["a", "gw-b/d"]);
    expect(listed({ hidden: ["a"] }, [rows[0]!, delegate])).toEqual([]);
    expect(listed({ hidden: ["gw-b/d"] }, [rows[0]!, delegate])).toEqual(["a"]);
  });

  test("do not hang on threads that name each other as parent", () => {
    const loop = [
      { id: "gw-b/x", host: "gw-b", cwd: "", parent: { id: "gw-b/y" } },
      { id: "gw-b/y", host: "gw-b", cwd: "", parent: { id: "gw-b/x" } },
    ] as never;
    expect(listed({}, loop)).toEqual([]);
  });
});

test("another computer lists its own threads and the ones marked for it", () => {
  expect(isShownOn({}, HERE, HERE)).toBe(true);
  expect(isShownOn({}, "gw-b", HERE)).toBe(false);
  expect(isShownOn({ host: "gw-b" }, "gw-b", HERE)).toBe(true);
  expect(isShownOn({ host: "gw-b", shownOn: { "gw-b": false } }, "gw-b", HERE)).toBe(false);
  expect(isShownOn({ shownOn: { "gw-b": true } }, "gw-b", HERE)).toBe(true);
});

test("a worktree is filed under its repository's folder", () => {
  expect(folderKeyOf({ cwd: "/wt/app-feature", worktree: { repo: "/code/app" } as never })).toBe("name:app");
});
