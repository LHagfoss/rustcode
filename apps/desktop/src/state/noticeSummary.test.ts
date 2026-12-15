import { describe, expect, test } from "bun:test";
import { resolveGitHubRefUrl, splitGitHubRefs, summarizeNotice } from "./noticeSummary";

describe("summarizeNotice", () => {
  test("shortens verbose pull request merge and failure notices", () => {
    expect(summarizeNotice("Pull request #4580: squash-merged and the remote branch was deleted")).toBe(
      "PR #4580 · Merged",
    );
    expect(summarizeNotice("Pull request #4579: a check failed; nothing was merged")).toBe(
      "PR #4579 · Checks failed",
    );
    expect(
      summarizeNotice(
        "Pull request #5267 failed CI on Linux desktop checks because a long failure message wrapped",
      ),
    ).toBe("PR #5267 · Checks failed");
    expect(summarizeNotice("Pull request #4579: 1 new review or comment from github-actions")).toBe(
      "PR #4579 · New comment",
    );
  });

  test("summarizes multi-PR and multi-clause notices concisely", () => {
    expect(
      summarizeNotice(
        "Pull request #4579: Has merge conflicts with its base · Checks failed: test · #4577: Merged",
      ),
    ).toBe("PR #4579 · Merge conflicts · Checks failed · #4577 · Merged");
  });

  test("leaves non-PR notices unchanged", () => {
    expect(summarizeNotice("Compacted conversation automatically")).toBe(
      "Compacted conversation automatically",
    );
  });
});

describe("splitGitHubRefs", () => {
  test("extracts PR and issue references as clickable segments", () => {
    expect(splitGitHubRefs("PR #4579 · Checks failed · #4577 · Merged", "pull")).toEqual([
      { kind: "ref", refKind: "pull", number: 4579, label: "PR #4579" },
      { kind: "text", text: " · Checks failed · " },
      { kind: "ref", refKind: "pull", number: 4577, label: "#4577" },
      { kind: "text", text: " · Merged" },
    ]);
    expect(splitGitHubRefs("Linked to Issue #42")).toEqual([
      { kind: "text", text: "Linked to " },
      { kind: "ref", refKind: "issue", number: 42, label: "Issue #42" },
    ]);
  });
});

describe("resolveGitHubRefUrl", () => {
  test("extracts an explicit GitHub URL from sourceText when present", () => {
    expect(
      resolveGitHubRefUrl(
        undefined,
        "pull",
        5267,
        "Pull request #5267: Fix (https://github.com/lhagfoss/rustcode/pull/5267)",
      ),
    ).toBe("https://github.com/lhagfoss/rustcode/pull/5267");
  });
});
