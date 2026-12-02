import { describe, expect, test } from "bun:test";
import { escapeStop, STOP_CONFIRM_MS } from "./stopConfirm";

describe("Escape twice to stop", () => {
  test("the first press only arms", () => {
    expect(escapeStop(null, 1_000)).toBe("arm");
  });

  test("a second press inside the window stops", () => {
    expect(escapeStop(1_000, 1_000)).toBe("stop");
    expect(escapeStop(1_000, 1_000 + STOP_CONFIRM_MS)).toBe("stop");
  });

  test("a slower second press arms again rather than stopping", () => {
    expect(escapeStop(1_000, 1_001 + STOP_CONFIRM_MS)).toBe("arm");
    expect(escapeStop(1_000, 60_000)).toBe("arm");
  });

  test("a clock that went backwards does not count as a fast press", () => {
    expect(escapeStop(2_000, 1_000)).toBe("arm");
  });
});
