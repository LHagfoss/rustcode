import { expect, test } from "bun:test";
import type { TranscriptItem } from "./thread";
import { verification } from "./verification";

const run = (cmd: string): Extract<TranscriptItem, { kind: "tool" }> => ({
  kind: "tool",
  id: cmd,
  title: "Bash",
  status: "completed",
  input: { cmd },
  diffs: [],
});

test("verification follows observed edits and the latest test result", () => {
  const pass = run("cd app && bun run check");
  const edit = { ...run(""), title: "Edit" };
  expect(verification([pass, run("git status")]).label).toBe("Test command passed");
  expect(verification([pass, edit]).label).toBe("Edited since test");
  expect(verification([pass, run("sed -i s/a/b/ file")]).warning).toBe(true);
  expect(verification([pass, edit, run("cargo test")]).warning).toBe(false);
  expect(verification([pass, { ...pass, exitCode: 1 }]).label).toBe("Test command failed");
  expect(verification([{ ...pass, status: "in_progress" }]).label).toBe("Testing…");
  expect(verification([run("cargo test --no-run"), run("pytest || true")]).label).toBe("No test observed");
});
