import { expect, test } from "bun:test";
import { splitReply } from "./splitReply";

test("reply disclosures preserve Markdown and leave examples and incomplete tags literal", () => {
  for (const gap of [" ", "\n"]) {
    const header = `<details>${gap}<summary>New thread IDs</summary>`;
    const body = "- 5298 — `abc`";
    const source = [header, "", body, "</details>"].join("\n");
    expect(splitReply(`Before\n${source}\nAfter`)).toEqual([
      { kind: "markdown", text: "Before" },
      { kind: "details", summary: "New thread IDs", text: body },
      { kind: "markdown", text: "After" },
    ]);
    for (const text of [
      header,
      "~~~html\n" + source + "\n~~~",
      source.replace("<details>", "<details onclick='x'>"),
    ]) {
      expect(splitReply(text)).toEqual([{ kind: "markdown", text }]);
    }
  }
});
