import { describe, expect, test } from "bun:test";
import { restartFixes } from "./serverRestart";

describe("a server warning the app can fix by restarting", () => {
  test("is one whose command is a server restart", () => {
    expect(restartFixes("rc server restart")).toBe(true);
    expect(restartFixes("rc server restart --when-idle")).toBe(true);
    expect(restartFixes("rustcode server restart")).toBe(true);
    expect(restartFixes("rc server restarts")).toBe(false);
    expect(restartFixes("rc server install")).toBe(false);
    expect(restartFixes("brew upgrade lhagfoss/tap/rustcode")).toBe(false);
    expect(restartFixes(null)).toBe(false);
  });
});
