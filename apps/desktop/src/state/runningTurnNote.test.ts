import { describe, expect, test } from "bun:test";
import { runningTurnNote, withRunningTurnNote } from "./runningTurnNote";

describe("runningTurnNote", () => {
  test("says nothing when no turn runs", () => {
    expect(runningTurnNote("trash", 0)).toBe("");
    expect(withRunningTurnNote("Gone.", "delete", 0)).toBe("Gone.");
  });

  test("warns that trashing or deleting stops the running turn", () => {
    expect(withRunningTurnNote("Moves to the Trash.", "trash", 1)).toBe(
      "Moves to the Trash. Its running turn is stopped first.",
    );
    expect(runningTurnNote("delete", 1)).toContain("stopped");
  });

  test("counts running threads in a bulk settle", () => {
    expect(runningTurnNote("settle", 1)).toBe(
      "One of them is still running: settling does not stop its turn.",
    );
    expect(runningTurnNote("settle", 3)).toBe(
      "3 of them are still running: settling does not stop their turns.",
    );
  });
});
