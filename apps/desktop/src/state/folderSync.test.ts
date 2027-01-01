import { expect, test } from "bun:test";
import type { AcpConnection, JsonObject } from "../acp/jsonrpc";
import { MockFolders } from "../acp/mockFolders";
import {
  type FolderRows,
  layoutRows,
  localKey,
  mergeRows,
  projectFolders,
  recordFolders,
  recordLayout,
  recordOrder,
} from "./folderReplica";
import { folderExchange } from "./folderSync";
import { publishAppearance, recordProjectIcon } from "./projectAppearance";
import {
  type Folder,
  fileThreads,
  moveFolderMember,
  projectFoldersForThreads,
  readFolders,
  saveFolders,
} from "./threadFolders";

const layout: Folder[] = [
  { key: "folder-a", label: "Launch", ids: ["other/work", "work"], defaultCwd: "/private/location" },
  { key: "folder-b", label: "Website", ids: [] },
  { key: "unassigned", label: "Unassigned", ids: ["skip"], looseIds: ["skip"] },
];

test("two desktops exchange folder membership and manual order across opposite views of the same host", async () => {
  const server = new MockFolders();
  const calls: JsonObject[] = [];
  const peer = {
    request: async (_: string, params: JsonObject) => {
      calls.push(params);
      return server.sync(params);
    },
  } as unknown as AcpConnection;
  const sync = folderExchange();
  const initial = recordOrder(recordFolders({}, layout, "here", true), "here", "threads", [
    "other/work",
    "work",
  ]);
  const returned = await sync(peer, initial);
  expect(JSON.stringify(calls)).not.toContain("/private/location");
  expect(calls[0]?.rows).toEqual({});
  expect(returned).toEqual(initial);
  expect(await sync(peer, initial)).toBeUndefined();
  expect(calls.at(-1)?.rows).toEqual({});
  const other = await folderExchange()(peer, {});
  const folders = projectFolders(other!, [], "other");
  expect(folders[0]?.ids).toEqual(["work", "here/work"]);
  expect(folders[0]?.defaultCwd).toBeUndefined();
  expect(other!["order:threads"]?.ids?.map((id) => localKey(id, "other"))).toEqual(["work", "here/work"]);
  expect(folders[2]?.looseIds).toEqual(["here/skip"]);
  const moved = recordFolders(other!, fileThreads(folders, "folder-b", ["work"]), "other");
  await folderExchange()(peer, moved);
  const updated = await sync(peer, initial);
  const here = projectFolders(updated!, layout, "here");
  expect(here[0]).toMatchObject({ ids: ["work"], defaultCwd: "/private/location" });
  expect(here[1]?.ids).toEqual(["other/work"]);
});

test("reconnecting merges independent edits and does not undo a deletion or a newer move", () => {
  const seed = recordFolders({}, layout, "here", true);
  const a = recordFolders(seed, fileThreads(layout, "folder-b", ["work"]), "here");
  const b = recordFolders(
    seed,
    layout.map((f) => (f.key === "folder-a" ? { ...f, label: "Releases" } : f)),
    "here",
  );
  const merged = mergeRows(a, b);
  expect(merged).toEqual(mergeRows(b, a));
  const result = projectFolders(merged, layout, "here");
  expect(result[0]).toMatchObject({ label: "Releases", ids: ["other/work"] });
  expect(result[1]?.ids).toEqual(["work"]);
  const deleted = recordFolders(merged, result.slice(1), "here");
  expect(mergeRows(deleted, seed)).toBe(deleted);
  expect(projectFolders(deleted, layout, "here").map((f) => f.label)).toEqual(["Website", "Unassigned"]);
});

test("a machine transfer changes the key in place, including a deliberate removal", () => {
  const before = readFolders();
  try {
    saveFolders([{ ...layout[0]!, shelf: { ids: ["work"] } }, ...layout.slice(1)]);
    moveFolderMember("work", "away/work");
    moveFolderMember("skip", "away/skip");
    expect(readFolders()[0]?.ids).toEqual(["other/work", "away/work"]);
    expect(readFolders()[0]?.shelf?.ids).toEqual(["away/work"]);
    expect(readFolders()[2]?.looseIds).toEqual(["away/skip"]);
  } finally {
    saveFolders(before);
  }
});

test("independent imports keep both folders and explicitly loose threads", () => {
  const original = recordFolders({}, layout, "here", true);
  const second = recordFolders({}, [{ key: "folder-c", label: "Launch", ids: ["new"] }], "other", true);
  const combined: FolderRows = mergeRows(original, second);
  const folders = projectFolders(combined, layout, "here");
  expect(folders.map((f) => f.label)).toEqual(["Launch", "Launch (2)", "Website", "Unassigned"]);
  expect(folders[1]?.ids).toEqual(["other/new"]);
  expect(
    projectFoldersForThreads(folders, [{ id: "skip", cwd: "/private/location", title: "Skip" }])[0]?.ids,
  ).not.toContain("skip");
});

test("sync preserves local shelves and drops members filed elsewhere by a peer", () => {
  const local = [
    { ...layout[0]!, shelf: { ids: ["other/work", "work", "implicit"], until: 12345 } },
    { ...layout[1]!, shelf: { ids: [] } },
    layout[2]!,
  ];
  const rows = recordFolders({}, local, "here");
  const peer = projectFolders(rows, [], "other");
  expect(peer[0]?.shelf).toBeUndefined();
  expect(peer[1]?.shelf).toBeUndefined();
  const moved = recordFolders(rows, fileThreads(peer, "unassigned", ["work"]), "other");
  const refreshed = projectFolders(moved, local, "here");
  expect(refreshed[0]?.shelf).toEqual({ ids: ["work", "implicit"], until: 12345 });
  expect(refreshed[1]?.shelf).toEqual({ ids: [] });
});

test("phone icons go only to their project owner, once per connection or change", async () => {
  const calls: JsonObject[] = [];
  const peer = {
    request: async (_: string, params: JsonObject) => {
      calls.push(params);
    },
  } as unknown as AcpConnection;
  recordProjectIcon("other", "/private", "Code:Red");
  recordProjectIcon("studio", "/code/app", "Globe:Green");
  await publishAppearance(peer, "studio", "laptop");
  await publishAppearance(peer, "studio", "laptop");
  recordProjectIcon("studio", "/code/app", "");
  await publishAppearance(peer, "studio", "laptop");
  expect(calls).toEqual([
    { appearance: { machine: "laptop", icons: { "/code/app": "Globe:Green" } } },
    { appearance: { machine: "laptop", icons: { "/code/app": "" } } },
  ]);
});

test("one thread can belong to a folder and an independent manual group", () => {
  const legacy = recordFolders({}, layout, "here");
  expect(layoutRows(legacy, true)).toEqual({});
  const both = recordLayout(legacy, [{ key: "folder-new", label: "Task", ids: ["work"] }], "here", true);
  expect(projectFolders(layoutRows(both, true), [], "here")[0]?.ids).toEqual(["work"]);
  expect(layoutRows(recordLayout(both, [], "here", true), false)).toEqual(legacy);
  expect(layoutRows(recordLayout(both, [], "here", false), true)).toEqual(layoutRows(both, true));
});

test("manual groups reach a current peer without stopping folder sync with an older one", async () => {
  const manual = [{ key: "folder-new", label: "Task", ids: ["work"] }];
  const both = recordLayout(recordFolders({}, layout, "here"), manual, "here", true);
  const server = new MockFolders();
  const peer = { request: async (_: string, params: JsonObject) => server.sync(params) };
  expect(await folderExchange()(peer as unknown as AcpConnection, both)).toEqual(both);
  const other = await folderExchange()(peer as unknown as AcpConnection, {});
  expect(projectFolders(layoutRows(other!, true), [], "other")[0]?.ids).toEqual(["here/work"]);

  const oldServer = new MockFolders();
  const oldPeer = {
    request: async (_: string, { revision, rows }: JsonObject) => {
      expect(Object.keys(rows as JsonObject).filter((key) => key.startsWith("group:"))).toEqual([]);
      const { groups: _groups, ...answer } = oldServer.sync({ revision: revision!, rows: rows! });
      return answer;
    },
  };
  const received = await folderExchange()(oldPeer as unknown as AcpConnection, both);
  expect(received).toEqual(layoutRows(both, false));
  expect(mergeRows(both, received!)).toBe(both);
});
