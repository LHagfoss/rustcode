/** What a pull request wake line reports, read from its words: a merge, a failure, or a comment. */
export type PullRequestEvent = "merged" | "failed" | "comment" | "passed";

export function summarizeRecovery(text: string) {
  return text.replace(/GitHub reads work again after \d+ failed checks?/gi, "GitHub reads restored");
}

/**
 * The event a wake divider names, for its icon and tone. A line naming several pull requests is
 * as bad as its worst: a failure or conflict anywhere in it makes it a failure.
 */
export function pullRequestEvent(line: string): PullRequestEvent | undefined {
  if (!/^Pull request #\d+/.test(line)) return undefined;
  const words = summarizeRecovery(line).toLowerCase();
  if (/\bfailed\b|conflict|nothing was merged/.test(words)) return "failed";
  if (/merged/.test(words)) return "merged";
  if (/review|comment/.test(words)) return "comment";
  if (/checks passed/.test(words)) return "passed";
  return undefined;
}
