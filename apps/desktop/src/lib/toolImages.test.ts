import { expect, test } from "bun:test";
import { parseSessionUpdate } from "../acp/types";
import { MAX_TOOL_IMAGES, toolImages } from "./toolImages";

const png = { type: "image", mimeType: "image/png", data: "aGVsbG8=" };

test("an image block in a call's content shows inline", () => {
  expect(toolImages({ content: [{ type: "content", content: png }] })).toEqual([
    { src: "data:image/png;base64,aGVsbG8=" },
  ]);
});

test("a replayed image names its kept file", () => {
  const replayed = { type: "image", mimeType: "image/png", data: "", uri: "file:///home/me/a%20b.png" };
  expect(toolImages({ content: [{ type: "content", content: replayed }] })).toEqual([
    { path: "/home/me/a b.png" },
  ]);
});

test("Codex's MCP result in rawOutput carries its pictures", () => {
  const raw = { content: [{ type: "text", text: "shot" }, png] };
  expect(toolImages({ rawOutput: raw })).toHaveLength(1);
  const items = [{ type: "inputImage", imageUrl: "data:image/jpeg;base64,eA==" }];
  expect(toolImages({ rawOutput: items })).toEqual([{ src: "data:image/jpeg;base64,eA==" }]);
});

test("text, non-image data and missing data show nothing, and many are capped", () => {
  expect(
    toolImages({ content: [{ type: "content", content: { type: "text", text: "x" } }] }),
  ).toBeUndefined();
  expect(
    toolImages({
      content: [{ type: "content", content: { type: "image", mimeType: "text/html", data: "x" } }],
    }),
  ).toBeUndefined();
  const many = Array.from({ length: 12 }, () => ({ type: "content", content: png }));
  expect(toolImages({ content: many })).toHaveLength(MAX_TOOL_IMAGES);
});

test("a tool call update keeps its pictures", () => {
  const event = parseSessionUpdate({
    sessionId: "s",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      content: [{ type: "content", content: png }],
    },
  });
  expect(event.kind === "toolCallUpdate" && event.images).toEqual([
    { src: "data:image/png;base64,aGVsbG8=" },
  ]);
});
