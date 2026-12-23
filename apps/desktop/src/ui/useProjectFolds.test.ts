import { expect, test } from "bun:test";
import { projectFolds } from "./useProjectFolds";

test("selection reveals the right heading, while refresh preserves manual collapse and Shift-click", () => {
  const keys = ["dots", "rust"];
  const view = { keys, selected: "a", target: "rust" };
  const loose = { keys, selected: "outside", loose: true };
  expect(projectFolds(view, loose, [])).toEqual(keys);
  expect(projectFolds({ keys, selected: "outside" }, loose, [])).toEqual(keys);
  expect(projectFolds(loose, loose, [])).toEqual([]);
  expect(projectFolds(view, { keys, selected: "loading" }, [])).toEqual([]);
  expect(projectFolds(null, view, ["pinned"])).toEqual(["pinned", "dots"]);
  expect(projectFolds(view, view, keys)).toEqual(keys);
  expect(projectFolds(view, view, [])).toEqual([]);
  expect(projectFolds(view, { ...view, selected: "b", target: "dots" }, ["dots"])).toEqual(["rust"]);
  expect(projectFolds(view, { ...view, keys: [...keys, "new"], target: "new" }, ["dots"])).toEqual(keys);
});
