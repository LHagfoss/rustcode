import { describe, expect, test } from "bun:test";
import { draftLines, enterEdit, indentEdits, inlineSpans } from "./draftMarkdown";

const kinds = (text: string) => draftLines(text).map((line) => line.kind);
const marks = (text: string) => inlineSpans(text).map((s) => `${s.mark}:${text.slice(s.from, s.to)}`);

function press(marked: string, shift = false): string | null {
  const start = marked.indexOf("|");
  const edit = enterEdit(marked.replace("|", ""), start, start, shift);
  if (!edit) return null;
  const text = marked.replace("|", "");
  const next = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
  return `${next.slice(0, edit.caret)}|${next.slice(edit.caret)}`;
}

describe("draftLines", () => {
  test("names each block", () => {
    expect(kinds("# a\n- b\n1. c\n- [x] d\n> e\n---\nf")).toEqual([
      "heading",
      "bullet",
      "ordered",
      "task",
      "quote",
      "rule",
      "text",
    ]);
  });

  test("reads nothing inside a fence, closed or not", () => {
    expect(kinds("```ts\n# a\n- b\n```\n# c")).toEqual([
      "fenceOpen",
      "code",
      "code",
      "fenceClose",
      "heading",
    ]);
    expect(kinds("```\n~~~\n# a")).toEqual(["fenceOpen", "code", "code"]);
    expect(draftLines("```ts x\na")[1]?.lang).toBe("ts");
  });

  test("a marker alone is not a block yet", () => {
    expect(kinds("#\n-\n#hash\n1.5 is a number\n/path")).toEqual(Array(5).fill("text"));
  });

  test("offsets cover the draft exactly", () => {
    const text = "# a\n\n- b\n```\nx\n```";
    expect(
      draftLines(text)
        .map((l) => l.text)
        .join("\n"),
    ).toBe(text);
    for (const line of draftLines(text)) expect(text.startsWith(line.text, line.from)).toBe(true);
  });
});

describe("inlineSpans", () => {
  test.each([
    ["a **b** *c* ~~d~~ `e`", ["strong:**b**", "emphasis:*c*", "strike:~~d~~", "code:`e`"]],
    ["***a***", ["strong:***a***", "emphasis:*a*"]],
    ["*a **b***", ["emphasis:*a **b***", "strong:**b**"]],
    ["**a *b**", ["strong:**a *b**"]],
    ["`**a**`", ["code:`**a**`"]],
    ["snake_case_name and __init__.py", []],
    ["2 * 3 * 4", []],
    ["\\*a\\*", []],
    ["****", []],
    ["~a~", []],
  ])("%s", (text, expected) => {
    expect(marks(text)).toEqual(expected);
  });

  test("leaves URLs and references alone", () => {
    expect(inlineSpans("https://x.dev/*a*", [{ from: 0, to: 17 }])).toEqual([]);
  });
});

describe("enterEdit", () => {
  test.each([
    ["- a|", "- a\n- |"],
    ["9. a|", "9. a\n10. |"],
    ["- [x] a|", "- [x] a\n- [ ] |"],
    ["- a\n- |", "- a\n|"],
    ["- a\n  - |", "- a\n- |"],
    ["```ts|", "```ts\n|\n```"],
    ["```\n  a|\n```", "```\n  a\n  |\n```"],
    ["```\na\n\n|\n```", "```\na\n```\n|"],
    ["```\na\n```|\n```", "```\na\n```\n|"],
  ])("%j", (before, after) => {
    expect(press(before)).toBe(after);
  });

  test("sends from prose, quotes, and the middle of an item", () => {
    for (const draft of ["a|", "> a|", "- a|b", "# a|", "```\na\n```|"]) expect(press(draft)).toBeNull();
  });

  test("Shift goes on in a quote, and splits an item", () => {
    expect(press("> a|", true)).toBe("> a\n> |");
    expect(press("> a\n> |", true)).toBe("> a\n|");
    expect(press("- a|b", true)).toBe("- a\n- |b");
  });
});

test("Tab nests an item only under another, and is the field's elsewhere", () => {
  expect(indentEdits("- a\n- b", 6, 6, false)).toEqual([{ from: 4, to: 4, insert: "  " }]);
  expect(indentEdits("- a", 3, 3, false)).toEqual([]);
  expect(indentEdits("- a\n  - b", 9, 9, true)).toEqual([{ from: 4, to: 6, insert: "" }]);
  expect(indentEdits("a", 1, 1, false)).toBeNull();
});
