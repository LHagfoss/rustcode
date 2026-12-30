import { expect, test } from "bun:test";
import { emojiToken } from "./composerEmoji";

test("only the shortcode at the caret opens suggestions, including before punctuation", () => {
  const prefix = "look at https://example.org :smile: ".repeat(500);
  const draft = `${prefix}:wa, :wave:`;
  expect(emojiToken(draft, prefix.length + 3)).toEqual({
    start: prefix.length,
    end: prefix.length + 3,
    query: "wa",
  });
  expect(emojiToken(draft, prefix.length + 2)).toBeNull();
  expect(emojiToken(draft, draft.length)).toBeNull();
  expect(emojiToken("abc:wa", 6)).toBeNull();
  expect(emojiToken("`code :wa", 9)).toBeNull();
  expect(emojiToken(":wa", 0)).toBeNull();
  expect(emojiToken("\u00a0:", 2)).toEqual({ start: 1, end: 2, query: "" });
});
