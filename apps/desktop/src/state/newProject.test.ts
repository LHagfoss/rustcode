import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SessionSummary } from "../acp/types";
import { writeStorage } from "../lib/storage";
import {
  closeNewProject,
  defaultProjectParent,
  locationProblem,
  NEW_PROJECT_PARENT_KEY,
  openNewProject,
  parentOfPath,
  rememberedProjectParent,
  rememberProjectParent,
  resolveParentInput,
  useNewProjectDialog,
} from "./newProject";
import { useApp } from "./store";
import { LOCAL_HOST } from "./threadKeys";

function session(cwd: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: `s-${cwd}`,
    cwd,
    updatedAt: 1000,
    ...extra,
  };
}

describe("new project helpers", () => {
  const originalStorage = globalThis.localStorage;
  const backing = new Map<string, string>();

  beforeEach(() => {
    backing.clear();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => {
          backing.set(key, String(value));
        },
        removeItem: (key: string) => {
          backing.delete(key);
        },
      },
    });
    writeStorage(NEW_PROJECT_PARENT_KEY, "{}");
    closeNewProject();
    useApp.setState({ selectedId: null, newThreadHost: LOCAL_HOST, switcherOpen: false });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: originalStorage,
    });
  });

  test("parentOfPath extracts parent folders on POSIX and Windows and ignores roots", () => {
    expect(parentOfPath("/Users/me/code/rustcode")).toBe("/Users/me/code");
    expect(parentOfPath("/Users/me/code/rustcode/")).toBe("/Users/me/code");
    expect(parentOfPath("/Users")).toBe("/");
    expect(parentOfPath("/")).toBeNull();
    expect(parentOfPath("~")).toBeNull();
    expect(parentOfPath("")).toBeNull();
    expect(parentOfPath("C:\\Users\\me\\code\\app")).toBe("C:\\Users\\me\\code");
    expect(parentOfPath("C:\\Users")).toBe("C:\\");
    expect(parentOfPath("C:\\")).toBeNull();
  });

  test("defaultProjectParent prefers remembered parent, then current project's parent, then most common parent", () => {
    const sessions = [
      session("/Users/me/code/rustcode", { updatedAt: 3000 }),
      session("/Users/me/code/api", { updatedAt: 2000 }),
      session("/Users/me/notes/wiki", { updatedAt: 1000 }),
    ];

    expect(
      defaultProjectParent({
        host: LOCAL_HOST,
        currentCwd: "/Users/me/notes/wiki",
        sessions,
        remembered: "/Users/me/projects",
      }),
    ).toBe("/Users/me/projects");

    expect(
      defaultProjectParent({
        host: LOCAL_HOST,
        currentCwd: "/Users/me/notes/wiki",
        sessions,
      }),
    ).toBe("/Users/me/notes");

    expect(
      defaultProjectParent({
        host: LOCAL_HOST,
        sessions,
      }),
    ).toBe("/Users/me/code");
  });

  test("defaultProjectParent resolves worktree paths to their repository parent and ignores data folders", () => {
    const sessions = [
      session("/Users/me/.config/rustcode/worktrees/rustcode/feat-x", {
        worktree: {
          path: "/Users/me/.config/rustcode/worktrees/rustcode/feat-x",
          repo: "/Users/me/code/rustcode",
          branch: "feat/x",
        },
        updatedAt: 5000,
      }),
    ];

    expect(
      defaultProjectParent({
        host: LOCAL_HOST,
        currentCwd: "/Users/me/.config/rustcode/worktrees/rustcode/feat-x",
        sessions,
      }),
    ).toBe("/Users/me/code");
  });

  test("defaultProjectParent scopes candidates to the requested host", () => {
    const sessions = [
      session("/Users/me/code/rustcode", { updatedAt: 3000 }),
      session("/srv/apps/api", { id: "vps/1", host: "vps", updatedAt: 2000 }),
    ];

    expect(
      defaultProjectParent({
        host: "vps",
        sessions,
        registeredPaths: ["/Users/me/code/local-only"],
      }),
    ).toBe("/srv/apps");
  });

  test("resolveParentInput expands tilde and trims trailing slashes", () => {
    expect(resolveParentInput("~/code/", "/home/lucas")).toBe("/home/lucas/code");
    expect(resolveParentInput("~", "/home/lucas")).toBe("/home/lucas");
    expect(resolveParentInput("/home/lucas/code///", "/home/lucas")).toBe("/home/lucas/code");
    expect(resolveParentInput("/", "/home/lucas")).toBe("/");
    expect(resolveParentInput("C:\\code\\", null)).toBe("C:\\code");
    expect(resolveParentInput("C:\\", null)).toBe("C:\\");
  });

  test("locationProblem validates empty, relative, tilde and absolute paths", () => {
    expect(locationProblem("", null)).toBe("Choose a location");
    expect(locationProblem("   ", null)).toBe("Choose a location");
    expect(locationProblem("~/code", null)).toBe("Enter a full path or choose a folder");
    expect(locationProblem("~/code", "/home/lucas")).toBeNull();
    expect(locationProblem("relative/path", "/home/lucas")).toBe("Enter an absolute folder path");
    expect(locationProblem("/home/lucas/code", null)).toBeNull();
    expect(locationProblem("C:\\Users\\me\\code", null)).toBeNull();
  });

  test("rememberProjectParent stores parents independently per host", () => {
    rememberProjectParent(LOCAL_HOST, "/Users/me/code");
    rememberProjectParent("vps", "/srv/apps");
    expect(rememberedProjectParent(LOCAL_HOST)).toBe("/Users/me/code");
    expect(rememberedProjectParent("vps")).toBe("/srv/apps");
  });

  test("openNewProject closes command palette and carries host context", () => {
    useApp.setState({ switcherOpen: true, newThreadHost: "studio" });
    openNewProject();
    expect(useApp.getState().switcherOpen).toBe(false);
    expect(useNewProjectDialog.getState().request).toEqual({ host: "studio", parent: undefined });

    openNewProject({ host: LOCAL_HOST, parent: "/Users/me/code" });
    expect(useNewProjectDialog.getState().request).toEqual({
      host: LOCAL_HOST,
      parent: "/Users/me/code",
    });

    closeNewProject();
    expect(useNewProjectDialog.getState().request).toBeNull();
  });
});
