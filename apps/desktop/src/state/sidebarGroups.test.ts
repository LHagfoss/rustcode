// The sidebar's project folders without a window: one flat list of every computer's threads, and
// with "Group by project" on, matching folder names share a group.

import { expect, test } from "bun:test";
import type { SessionSummary } from "../acp/types";
import { byProjectName, filteredNeedsCount, hostOf, projectDrop, sidebarProjects } from "./sidebarGroups";
import { LOCAL_HOST } from "./threadKeys";

const LINUX = "gw-7c1d9e4f2a8b6d30";
const STUDIO = "gw-8e1f4b7a5c2d4e6f";

function thread(id: string, cwd: string, host?: string): SessionSummary {
  return { id: host ? `${host}/${id}` : id, host, cwd, title: id };
}

const local = thread("local-1", "/Users/you/code/notes");
const linux = thread("mock-linux-1", "/home/lars/code/rustcode", LINUX);
const linuxOther = thread("mock-linux-2", "/home/lars/code/site", LINUX);
const studio = thread("mock-studio-1", "/Users/lars/code/notes", STUDIO);

test("a thread without a host runs on this computer", () => {
  expect(hostOf(local)).toBe(LOCAL_HOST);
  expect(hostOf(linux)).toBe(LINUX);
});

test("projects group matching names across computers and worktrees under their repository", () => {
  const worktree = { ...linuxOther, worktree: { repo: linux.cwd, path: "/tmp/tree", branch: "task" } };
  const groups = sidebarProjects([local, linux, worktree, studio]);
  expect(groups).toHaveLength(2);
  expect(groups[0]?.items).toEqual([local, studio]);
  expect(groups[1]?.items).toEqual([linux, worktree]);
  expect(groups[0]?.project).toBe(local.cwd);
  expect(sidebarProjects([studio, local])[0]?.project).toBe(local.cwd);
});

test("only a folder on this computer can start a thread", () => {
  const groups = sidebarProjects([local, linux]);
  expect(groups[0]?.project).toBe(local.cwd);
  expect(groups[1]?.project).toBeUndefined();
  expect(sidebarProjects([])).toEqual([]);
});

test("folders are A to Z by name, not by which thread changed last", () => {
  const site = thread("s", "/Users/you/code/Site");
  const app = thread("a", "/Users/you/code/app");
  const names = byProjectName(sidebarProjects([site, local, app])).map((g) => g.label);
  expect(names).toEqual(["app", "notes", "Site"]);
});

test("needs-you count includes only filtered threads and counts each once", () => {
  const items = [{ threadId: local.id }, { threadId: local.id }, { threadId: linux.id }];
  expect(filteredNeedsCount(items, new Set([local.id]))).toBe(1);
  expect(filteredNeedsCount(items, new Set([local.id, linux.id]))).toBe(2);
  expect(filteredNeedsCount(items, new Set())).toBe(0);
});

test("a thread dropped on another project's group moves to that project's folder on its own computer", () => {
  const [notes, rustcode] = [sidebarProjects([local, studio])[0]!, sidebarProjects([linux])[0]!];
  const localSite = thread("local-2", "/Users/you/code/site");
  expect(projectDrop(notes, localSite)).toEqual({ kind: "move", path: "/Users/you/code/notes" });
  expect(projectDrop(notes, thread("mock-studio-2", "/Users/lars/code/site", STUDIO))).toEqual({
    kind: "move",
    path: "/Users/lars/code/notes",
  });
  expect(projectDrop(notes, { ...local, cwd: "/Users/you/code/notes/" })).toEqual({ kind: "none" });
  expect(projectDrop(rustcode, localSite, [local, studio, linux])).toEqual({
    kind: "moveMachine",
    host: LINUX,
    path: "/home/lars/code/rustcode",
  });
  expect(projectDrop({ items: [thread("bare", "")] }, localSite)).toEqual({ kind: "none" });
});

test("a project its machine has no folder for moves the thread to a computer that has one", () => {
  const notes = sidebarProjects([local])[0]!;
  const studioNote = thread("mock-studio-9", "/Users/lars/code/notes", STUDIO);
  expect(
    projectDrop(notes, thread("mock-linux-2", "/home/lars/code/site", LINUX), [local, studioNote]),
  ).toEqual({
    kind: "moveMachine",
    host: LOCAL_HOST,
    path: "/Users/you/code/notes",
  });
  expect(
    projectDrop(notes, thread("mock-studio-2", "/Users/lars/code/site", STUDIO), [local, studioNote]),
  ).toEqual({ kind: "move", path: "/Users/lars/code/notes" });
});

test("a machine a group shows a row on comes before this computer", () => {
  const shared = sidebarProjects([local, studio])[0]!;
  expect(
    projectDrop(shared, thread("mock-linux-2", "/home/lars/code/site", LINUX), [local, studio, linux]),
  ).toEqual({ kind: "moveMachine", host: LOCAL_HOST, path: "/Users/you/code/notes" });
  const studioFirst = sidebarProjects([studio, local])[0]!;
  expect(
    projectDrop(studioFirst, thread("mock-linux-2", "/home/lars/code/site", LINUX), [local, studio, linux]),
  ).toEqual({ kind: "moveMachine", host: STUDIO, path: "/Users/lars/code/notes" });
});
