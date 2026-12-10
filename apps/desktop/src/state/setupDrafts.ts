import { appendToDraft } from "../lib/reviewFeedback";
import { type ComposeExtras, carriesExtras, emptyExtras } from "./compose";
import { type DraftBook, withDraft } from "./drafts";
import type { PendingSetup } from "./setup";

export const NEW_DRAFT = "new";
const SETUP_ID = /^setup-/;

interface DraftBooks {
  drafts: DraftBook;
  extras: Record<string, ComposeExtras>;
}

/** A starting thread has a draft of its own, so its follow-up is never the new-thread screen's. */
export function composerKey(threadId: string | undefined, pending: PendingSetup | null): string {
  return threadId ?? pending?.id ?? NEW_DRAFT;
}

/** Both books with one composer's draft moved to another key, after anything already written there. */
export function movedDraft({ drafts, extras }: DraftBooks, from: string, to: string): DraftBooks {
  if (from === to) return { drafts, extras };
  const text = drafts[from] ?? "";
  const held = drafts[to] ?? "";
  const joined = text ? appendToDraft(held, text) : held;
  const { [from]: moving, ...others } = extras;
  if (!carriesExtras(moving)) {
    return { drafts: withDraft(withDraft(drafts, from, ""), to, joined), extras: others };
  }
  const shift = joined.length - text.length;
  const mine = others[to] ?? emptyExtras;
  const mentions = [...(mine.mentions ?? []), ...(moving?.mentions ?? [])];
  return {
    drafts: withDraft(withDraft(drafts, from, ""), to, joined),
    extras: {
      ...others,
      [to]: {
        ...mine,
        command: mine.command ?? moving?.command,
        links: [...mine.links, ...(moving?.links ?? [])],
        attachments: [
          ...mine.attachments,
          ...(moving?.attachments ?? []).map((a) => (a.kind === "text" ? { ...a, at: a.at + shift } : a)),
        ],
        ...(mentions.length ? { mentions } : {}),
      },
    },
  };
}

/** A restart ends every setup, so what was typed for one goes back to the new-thread screen. */
export function adoptedSetupDrafts(books: DraftBooks): DraftBooks {
  const ids = new Set([...Object.keys(books.drafts), ...Object.keys(books.extras)]);
  return [...ids]
    .filter((id) => SETUP_ID.test(id))
    .reduce((kept, id) => movedDraft(kept, id, NEW_DRAFT), books);
}
