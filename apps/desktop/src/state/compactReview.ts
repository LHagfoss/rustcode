import { create } from "zustand";
import { EMPTY_DRAFT, type ReviewDraftBook, updateReviewDrafts, withReviewDraft } from "./reviewDrafts";

export function compactReviewOrigin(host: string, repository: string, number: number): string {
  return `compact-pull:${JSON.stringify([host, repository.toLowerCase(), number])}\n`;
}

export function compactReviewDraft(book: ReviewDraftBook, origin: string) {
  const key = Object.keys(book).findLast((key) => key.startsWith(origin));
  if (key === undefined) return undefined;
  const draft = book[key];
  return draft?.compactEvent
    ? { key, head: key.slice(origin.length), draft, event: draft.compactEvent }
    : undefined;
}

export function moveCompactReview(book: ReviewDraftBook, origin: string, head: string): ReviewDraftBook {
  const previous = compactReviewDraft(book, origin);
  return withReviewDraft(previous ? withReviewDraft(book, previous.key, EMPTY_DRAFT) : book, origin + head, {
    ...EMPTY_DRAFT,
    note: previous?.draft.note ?? "",
    compactEvent: previous?.event ?? "COMMENT",
  });
}

export const usePostingCompactReview = create<ReadonlySet<string>>(() => new Set());

export async function postCompactReview(
  origin: string,
  reviewedHead: string,
  currentHead: string,
  post: () => Promise<boolean>,
): Promise<void> {
  const pending = usePostingCompactReview.getState();
  if (!reviewedHead || reviewedHead !== currentHead || pending.has(origin)) return;
  usePostingCompactReview.setState(new Set(pending).add(origin), true);
  try {
    if (await post()) updateReviewDrafts((book) => withReviewDraft(book, origin + reviewedHead, EMPTY_DRAFT));
  } finally {
    const next = new Set(usePostingCompactReview.getState());
    next.delete(origin);
    usePostingCompactReview.setState(next, true);
  }
}
