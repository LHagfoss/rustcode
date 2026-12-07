import { describe, expect, test } from "bun:test";
import { changeCount, changeSummary } from "./WhatsNewCard";

describe("changeCount", () => {
  test("counts notes across categories", () => {
    expect(changeCount("## New\n- One\n- Two\n\n## Faster\n- Three\n- Four\n- Five")).toBe(5);
  });

  test("has nothing to count without notes", () => {
    expect(changeCount(null)).toBe(0);
  });
});

describe("changeSummary", () => {
  test("names the count on the collapsed card", () => {
    expect(changeSummary(1)).toBe("RustCode updated · 1 change");
    expect(changeSummary(12)).toBe("RustCode updated · 12 changes");
    expect(changeSummary(0)).toBe("RustCode updated.");
  });
});
