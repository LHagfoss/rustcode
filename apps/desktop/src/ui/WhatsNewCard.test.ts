import { describe, expect, test } from "bun:test";
import { previewNotes } from "./WhatsNewCard";

describe("previewNotes", () => {
  test("takes the first notes across categories and counts the rest", () => {
    const notes = "## New\n- One\n- Two\n\n## Faster\n- Three\n- Four\n- Five";
    expect(previewNotes(notes)).toEqual({ items: ["One", "Two", "Three"], more: 2 });
  });

  test("shows every note when there are few", () => {
    expect(previewNotes("## New\n- Only")).toEqual({ items: ["Only"], more: 0 });
  });

  test("has nothing to show without notes", () => {
    expect(previewNotes(null)).toEqual({ items: [], more: 0 });
  });
});
