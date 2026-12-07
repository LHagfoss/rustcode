import { describe, expect, test } from "bun:test";
import { folderKeyOf, withoutHidden } from "./sidebarHidden";

const rows = [
  { id: "a", cwd: "/home/lucas/code/app" },
  { id: "gw/b", cwd: "/srv/app" },
  { id: "c", cwd: "/home/lucas/code/site" },
];

describe("withoutHidden", () => {
  test("drops a hidden thread and every thread in a hidden folder, on any machine", () => {
    expect(withoutHidden(rows, ["c"], [], false).map((r) => r.id)).toEqual(["a", "gw/b"]);
    expect(withoutHidden(rows, [], ["name:app"], false).map((r) => r.id)).toEqual(["c"]);
  });

  test("keeps every row while Show hidden is on", () => {
    expect(withoutHidden(rows, ["c"], ["name:app"], true)).toBe(rows);
  });

  test("files a worktree under its repository's folder", () => {
    expect(folderKeyOf({ cwd: "/wt/app-feature", worktree: { repo: "/code/app" } as never })).toBe(
      "name:app",
    );
  });
});
