import { expect, test } from "bun:test";
import { splitReply } from "../smartui/splitReply";
import { modelMesh, modelRef, rasterize } from "./modelMesh";

test("a model fence preserves its revision and cannot request arbitrary paths", () => {
  const source = "sample-abcdef 2";
  expect(splitReply(`\`\`\`rustcode-3d\n${source}\n\`\`\``)).toEqual([
    { kind: "model", source, index: 0, complete: true },
  ]);
  expect(modelRef(source)).toEqual({ design: "sample-abcdef", version: 2 });
  for (const bad of ["../part 1", "part 0", "part 1.stl", "sample 1\nextra"])
    expect(modelRef(bad)).toBeNull();
});
test("binary STL checks length and finite vertices before drawing", () => {
  const data = new Uint8Array(134);
  const view = new DataView(data.buffer);
  view.setUint32(80, 1, true);
  view.setFloat32(108, 20, true);
  view.setFloat32(124, 20, true);
  expect(modelMesh(data)).toHaveLength(9);
  expect(() => modelMesh(data.slice(1))).toThrow();
  view.setFloat32(96, NaN, true);
  expect(() => modelMesh(data)).toThrow();
});

test("zoomed thin faces only consume the pixels they span", () => {
  const frame = { width: 512, height: 512, data: new Uint8ClampedArray(512 * 512 * 4) };
  const triangle = [-0.25, 0, 0.25, 0.25, 0, -0.25, 0.25, 0, -0.24];
  const points = new Float32Array(Array(100).fill(triangle).flat());
  expect(rasterize(frame, new Uint8ClampedArray([255, 255, 255]), points, 0, 0, 2, 0, 0)).toBe(true);
  expect(frame.data[(256 * 512 + 258) * 4 + 3]).toBe(255);
});
