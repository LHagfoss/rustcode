import { expect, test } from "bun:test";
import {
  compactReviewDraft,
  compactReviewOrigin,
  moveCompactReview,
  postCompactReview,
} from "./compactReview";
import {
  EMPTY_DRAFT,
  parseReviewDrafts,
  setReviewDraft,
  useReviewDrafts,
  withReviewDraft,
} from "./reviewDrafts";

test("compact review drafts round-trip across distinct machines, repositories and pull numbers", () => {
  const local = compactReviewOrigin("", "Owner/Repo", 7);
  const remote = compactReviewOrigin("machine", "owner/repo", 7);
  const otherRepo = compactReviewOrigin("", "owner/other", 7);
  const otherPull = compactReviewOrigin("", "owner/repo", 8);
  const draft = { ...EMPTY_DRAFT, note: "Keep this review", compactEvent: "REQUEST_CHANGES" } as const;
  const book = withReviewDraft(moveCompactReview({}, remote, "abc"), `${local}abc`, draft);
  const saved = parseReviewDrafts(JSON.stringify(book));
  expect(compactReviewDraft(saved, local)?.draft).toEqual(draft);
  expect(compactReviewDraft(saved, remote)?.event).toBe("COMMENT");
  expect(compactReviewDraft(saved, otherRepo)).toBeUndefined();
  expect(compactReviewDraft(saved, otherPull)).toBeUndefined();
  expect(compactReviewOrigin("", "owner/repo", 7)).toBe(local);

  const confirmed = moveCompactReview(saved, local, "def");
  expect(compactReviewDraft(confirmed, local)).toMatchObject({ head: "def", draft });
  expect(confirmed[`${local}abc`]).toBeUndefined();
  expect(withReviewDraft(confirmed, `${local}def`, EMPTY_DRAFT)).toEqual(
    moveCompactReview({}, remote, "abc"),
  );
});

test("stale and duplicate posts are blocked, and only a successful post clears a review", async () => {
  const origin = compactReviewOrigin("", "owner/repo", 73);
  const key = `${origin}abc`;
  const draft = { ...EMPTY_DRAFT, note: "Review", compactEvent: "APPROVE" } as const;
  const read = () => compactReviewDraft(useReviewDrafts.getState().book, origin);
  setReviewDraft(key, draft);
  try {
    let calls = 0;
    const post = async () => {
      calls++;
      return false;
    };
    await postCompactReview(origin, "abc", "def", post);
    expect(calls).toBe(0);
    const failed = postCompactReview(origin, "abc", "abc", post);
    await postCompactReview(origin, "abc", "abc", post);
    await failed;
    expect(calls).toBe(1);
    expect(read()?.draft).toEqual(draft);
    await postCompactReview(origin, "abc", "abc", async () => true);
    expect(read()).toBeUndefined();
  } finally {
    setReviewDraft(key, EMPTY_DRAFT);
  }
});
