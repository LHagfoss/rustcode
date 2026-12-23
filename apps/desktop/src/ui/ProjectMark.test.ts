// A project's mark: the initials it shows, and the tint its name picks.

import { describe, expect, test } from "bun:test";
import { testStorage } from "../state/store.testkit";
import { projectInitials, projectTint } from "./ProjectMark";
import {
  folderIconProject,
  iconKey,
  openIconEditor,
  saveProjectIcon,
  useIconEditor,
  validIcon,
} from "./projectIcons";

describe("a project's mark", () => {
  test("two words give their first letters", () => {
    expect(projectInitials("Rust Code")).toBe("RC");
    expect(projectInitials("my-side project")).toBe("MS");
  });

  test("one word gives its ends, so the name is not only its first two letters", () => {
    expect(projectInitials("rustcode")).toBe("RE");
    expect(projectInitials("website")).toBe("WE");
  });

  test("a short name is itself", () => {
    expect(projectInitials("ui")).toBe("UI");
    expect(projectInitials("x")).toBe("X");
  });

  test("a name with nothing in it still draws something", () => {
    expect(projectInitials("")).toBe("?");
    expect(projectInitials("/")).toBe("?");
  });

  test("a name keeps its tint, and two names differ", () => {
    expect(projectTint("rustcode")).toBe(projectTint("rustcode"));
    expect(projectTint("rustcode")).not.toBe(projectTint("website"));
  });
});

test("a folder targets one project including worktrees, never an arbitrary member", () => {
  const main = { cwd: "/code/site" };
  const worktree = { cwd: "/work/branch", worktree: { repo: "/code/site/" } };
  expect(folderIconProject(undefined, [main, worktree])).toBeDefined();
  expect(iconKey(folderIconProject(undefined, [worktree])!)).toBe(iconKey({ path: main.cwd }));
  expect(folderIconProject(undefined, [main, { ...main, host: "remote" }])).toBeUndefined();
  expect(folderIconProject(undefined, [main, { cwd: "/other/site" }])).toBeUndefined();
  expect(folderIconProject(main.cwd, [])).toEqual({ path: main.cwd });
});

test("saved icons reopen for this project alone and reset to initials", async () => {
  const storage = testStorage();
  try {
    const project = { path: "/code/site" };
    const key = iconKey(project);
    const image = { image: "data:image/png;base64,abc" };
    expect(await saveProjectIcon(key, image)).toBe(true);
    await openIconEditor({ ...project, host: "remote" });
    expect(useIconEditor.getState().edit?.icon).toBeNull();
    await openIconEditor(project);
    expect(useIconEditor.getState().edit?.icon).toEqual(image);
    expect(await saveProjectIcon(key, { symbol: "Code", color: "Blue" })).toBe(true);
    await openIconEditor(project);
    expect(useIconEditor.getState().edit?.icon).toEqual({ symbol: "Code", color: "Blue" });
    expect(await saveProjectIcon(key, null)).toBe(true);
    await openIconEditor(project);
    expect(useIconEditor.getState().edit?.icon).toBeNull();
  } finally {
    useIconEditor.setState({ edit: null });
    storage.done();
  }
});

test("stored marks never load external images", () => {
  expect(validIcon({ image: "https://example.org/icon.png" })).toBeNull();
});
