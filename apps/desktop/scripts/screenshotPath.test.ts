import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { screenshotTarget } from "./screenshot-path";

const roots = ["/tmp", "/home/u/code/app", "/home/u/code/worktrees/app-fix"];

describe("screenshotTarget", () => {
  test("a bare file name goes to the scratch folder", () => {
    expect(screenshotTarget("after.png", "/home/u/code/app/apps/desktop", roots, "/tmp/shots")).toEqual({
      path: join("/tmp/shots", "after.png"),
    });
  });

  test("a path in a checkout or a temporary folder saves quietly", () => {
    expect(screenshotTarget("/home/u/code/worktrees/app-fix/x.png", "/", roots).warning).toBeUndefined();
    expect(screenshotTarget("/tmp/preview/x.png", "/", roots).warning).toBeUndefined();
  });

  test("a sibling folder of the checkouts warns that it will not show inline", () => {
    const target = screenshotTarget("/home/u/code/composer-preview/after.png", "/", roots);
    expect(target.path).toBe("/home/u/code/composer-preview/after.png");
    expect(target.warning).toContain("will not show");
  });

  test("a prefix of a checkout's name is not inside it", () => {
    expect(screenshotTarget("/home/u/code/app-artifacts/x.png", "/", roots).warning).toBeDefined();
  });
});
