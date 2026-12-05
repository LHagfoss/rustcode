import { describe, expect, test } from "bun:test";
import { titleSubtitle } from "./TextGeneration";

describe("titleSubtitle", () => {
  test("says other harnesses keep the first prompt when no model is picked", () => {
    expect(titleSubtitle(null)).toContain("keep their first prompt");
  });
  test("names the picked model as the writer for every harness", () => {
    expect(titleSubtitle("haiku")).toBe("Written by this model for every harness.");
  });
});
