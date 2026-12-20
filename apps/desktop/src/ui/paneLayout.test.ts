import { expect, test } from "bun:test";
import { closeSurface, moveSurface, openSurface } from "./paneLayout";

test("opening a surface selects its existing pane without duplicating it", () => {
  const a = openSurface(openSurface([], "details"), "changes");
  const b = openSurface(a, "preview", 1);
  expect(openSurface(b, "details", 1)).toEqual([
    { tabs: ["details", "changes"], active: "details" },
    { tabs: ["preview"], active: "preview" },
  ]);
  expect(closeSurface(b, "changes")[0]?.active).toBe("details");
  expect(closeSurface(b, "preview")).toEqual(a);
  expect(closeSurface(openSurface([], "details"), "details")).toEqual([]);
});
test("tabs move within and across panes and empty panes disappear", () => {
  const a = openSurface(openSurface([], "details"), "changes");
  const b = moveSurface(a, "details", "changes");
  expect(b[0]?.tabs).toEqual(["changes", "details"]);
  const c = openSurface(b, "preview", 1);
  expect(moveSurface(c, "preview", "changes")).toEqual([
    { tabs: ["preview", "changes", "details"], active: "preview" },
  ]);
  expect(moveSurface(c, "changes", "preview")[0]?.active).toBe("details");
});
