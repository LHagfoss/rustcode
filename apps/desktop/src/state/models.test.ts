import { afterEach, expect, test } from "bun:test";
import { changeModel, modelEvent, useModels } from "./models";

const state = (id = "t") => useModels.getState().threads.get(id);
afterEach(() => {
  useModels.setState({ threads: new Map() });
});

test("a requested 3D view can wait for the first successful drawing", () => {
  const views: string[] = [];
  const send = (event: string, source?: string) =>
    modelEvent({ sessionId: "t", event, source: source ?? null }, "t", (view) => views.push(view), 31);
  send("panel");
  expect(state()?.source).toBeUndefined();
  send("building");
  expect(state()?.status).toBe("building");
  send("saved", "mount 1");
  expect(state()?.source).toBe("mount 1");
  expect(state()?.status).toBeUndefined();
  send("unavailable");
  expect(state()?.source).toBe("mount 1");
  send("inline");
  expect(state()).toMatchObject({ inline: true, turn: 31, source: "mount 1" });
  expect(views).toEqual(["panel", "inline"]);
});

test("pausing a model keeps the selected revision and tracks newer saves", () => {
  const save = (source: string) =>
    modelEvent({ sessionId: "t", event: "saved", source }, "t", () => {
      throw new Error("Saving shouldn't open a view");
    });
  save("mount 1");
  changeModel("t", { follow: false });
  save("mount 2");
  expect(state()).toMatchObject({ source: "mount 1", latest: "mount 2", follow: false });
  changeModel("t", { follow: true, source: state()?.latest });
  save("mount 3");
  expect(state()?.source).toBe("mount 3");
});

test("background and paired threads cannot take over the selected model", () => {
  const views: string[] = [];
  for (const [sessionId, source] of [
    ["remote/t", "part 2"],
    ["other", "part 1"],
    ["t", "../part 3"],
    ["t", "part 0"],
  ] as const) {
    modelEvent({ sessionId, source, event: "panel" }, "t", (view) => views.push(view));
  }
  expect(views).toEqual([]);
  expect(state()).toBeUndefined();
  expect(state("remote/t")?.source).toBe("part 2");
  expect(state("other")?.source).toBe("part 1");
});
