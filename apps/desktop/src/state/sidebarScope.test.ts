import { expect, test } from "bun:test";
import { parseSessionList } from "../acp/types";
import { folderKeyOf } from "./sidebarHidden";
import { sidebarScope } from "./sidebarScope";
import { shownHere } from "./threadVisibility";

test("the project filter follows Git identity and worktrees across hosts without revealing hidden rows", () => {
  const project = "/Users/lucas/code/app";
  const local = { id: "local", cwd: project, remote: "git@github.com:org/app.git" };
  const worktree = parseSessionList({
    sessions: [
      {
        sessionId: "task",
        cwd: "/srv/wt",
        _meta: {
          rustcode: {
            remote: "https://github.com/org/app",
            worktree: { path: "/srv/wt", repo: "/srv/checkout" },
          },
        },
      },
    ],
  }).sessions[0]!;
  const task = { ...worktree, id: "vps/task", host: "vps" };
  const other = { id: "vps/other", host: "vps", cwd: "/srv/app", remote: "https://github.com/other/app" };
  const none = { id: "vps/none", host: "vps", cwd: "" };
  const rows = [local, task, other, none];
  const scope = (machines: string[], cwd: string | null, hidden: string[] = []) => {
    const v = { self: "mac", machines, shown: [], hidden, folders: [] };
    return sidebarScope(rows, shownHere(rows, v, [], folderKeyOf), null, cwd, v, ["vps"]);
  };
  expect(scope([], project).excluded.has("vps")).toBe(true);
  expect(scope([], project, [task.id]).excluded.size).toBe(0);
  expect(scope(["vps"], project).filtered).toEqual([local, task]);
  expect(scope(["vps"], project).otherProjects).toBe(true);
  expect(scope(["vps"], null).filtered).toEqual(rows);
});
