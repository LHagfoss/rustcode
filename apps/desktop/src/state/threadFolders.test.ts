import { expect, test } from "bun:test";
import type { SessionSummary } from "../acp/types";
import { fileThreads, folderGroups } from "./threadFolders";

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
