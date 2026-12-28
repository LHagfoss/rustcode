import { pullList, pullSummary } from "./pullQueries";
import { summarizeRecovery } from "./pullRequestEvent";
import { cachedPulls } from "./pulls";

export type GitHubRefKind = "pull" | "issue";

export type NoticeSegment =
  | { kind: "text"; text: string }
  | { kind: "ref"; refKind: GitHubRefKind; number: number; label: string };

const REPO_BASE_RE = /^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/(?:pull|issues)\/\d+/;
const REF_TOKEN_RE = /(?:^|(?<=[\s([]))(?:(Pull request|PR|Issue)\s+)?#(\d+)\b/gi;

function summarizePullClause(raw: string): string {
  const clause = raw.trim();
  if (clause.startsWith("Failed check: ")) return clause;
  const lower = clause.toLowerCase();
  if (/already merged/.test(lower)) return "Already merged";
  if (/merged/.test(lower) && !/nothing was merged|without merging/.test(lower)) {
    return "Merged";
  }
  if (/closed without merging/.test(lower)) return "Closed";
  if (/merge conflicts?/.test(lower)) return "Merge conflicts";
  if (/checks? failed|failed ci|ci failed/.test(lower)) return "Checks failed";
  if (/checks passed/.test(lower)) return "Checks passed";
  if (/merge failed/.test(lower)) return "Merge failed";
  if (/review requested/.test(lower)) return "Review requested";
  const commentMatch = /^(\d+)\s+new\s+(?:review|comment)/i.exec(clause);
  if (commentMatch?.[1]) {
    const n = Number(commentMatch[1]);
    return n === 1 ? "New comment" : `${n} new comments`;
  }
  if (/new review|new comment/.test(lower)) return "New comment";
  return summarizeRecovery(clause);
}

/**
 * Shortens verbose pull request notification lines into a compact divider summary
 * (e.g. `PR #12 · Merged`, `PR #14 · Checks failed`). Non-PR notices stay intact.
 */
export function summarizeNotice(text: string): string {
  const trimmed = text.trim();
  const prHead = /^(?:Pull request|PR)\s+(#\d+)(?::\s*|\s+)(.+)$/i.exec(trimmed);
  if (!prHead?.[1] || !prHead[2]) return trimmed;

  const rest = `${prHead[1]}: ${prHead[2]}`;
  const entries = rest.split(/ · (?=#\d+[:\s])/);
  const parts: string[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const match = /^#(\d+)(?::\s*|\s+)(.+)$/.exec(entry);
    if (!match?.[1] || !match[2]) {
      parts.push(entry);
      continue;
    }
    const label = i === 0 ? `PR #${match[1]}` : `#${match[1]}`;
    const clauses = match[2].split(" · ").map(summarizePullClause);
    const unique = [...new Set(clauses)];
    parts.push(`${label} · ${unique.join(" · ")}`);
  }

  return parts.join(" · ");
}

/** Splits a notice line into plain text and clickable PR / issue reference segments. */
export function splitGitHubRefs(text: string, defaultKind: GitHubRefKind = "issue"): NoticeSegment[] {
  const segments: NoticeSegment[] = [];
  let cursor = 0;

  for (const match of text.matchAll(REF_TOKEN_RE)) {
    const index = match.index ?? 0;
    if (index > cursor) {
      segments.push({ kind: "text", text: text.slice(cursor, index) });
    }
    const prefix = match[1]?.toLowerCase();
    const number = Number(match[2]);
    const refKind: GitHubRefKind =
      prefix === "pull request" || prefix === "pr" ? "pull" : prefix === "issue" ? "issue" : defaultKind;
    segments.push({ kind: "ref", refKind, number, label: match[0] });
    cursor = index + match[0].length;
  }

  if (cursor < text.length) {
    segments.push({ kind: "text", text: text.slice(cursor) });
  }
  return segments;
}

function repoBaseFor(cwd: string): string | undefined {
  const cached = cachedPulls(cwd);
  if (cached) {
    for (const pull of cached) {
      const m = pull.url ? REPO_BASE_RE.exec(pull.url) : null;
      if (m?.[1]) return m[1];
    }
  }
  for (const state of ["all", "open", "closed", "merged"] as const) {
    const list = pullList(cwd, state);
    if (!list) continue;
    for (const pull of list.pulls) {
      const m = pull.url ? REPO_BASE_RE.exec(pull.url) : null;
      if (m?.[1]) return m[1];
    }
  }
  return undefined;
}

/**
 * Resolves a GitHub URL for a PR or issue number from the message text or cached
 * pull request metadata for `cwd`.
 */
export function resolveGitHubRefUrl(
  cwd: string | undefined,
  kind: GitHubRefKind,
  number: number,
  sourceText?: string,
): string | undefined {
  if (sourceText) {
    const direct = new RegExp(`https?://[^\\s)]+/(?:pull|issues)/${number}\\b`).exec(sourceText);
    if (direct?.[0]) return direct[0];
  }
  if (!cwd) return undefined;
  if (kind === "pull") {
    const direct = pullSummary(cwd, number)?.url;
    if (direct) return direct;
  }
  const base = repoBaseFor(cwd);
  if (!base) return undefined;
  return `${base}/${kind === "pull" ? "pull" : "issues"}/${number}`;
}
