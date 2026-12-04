import type { ComposeExtras } from "./compose";
import { MAX_DRAFT_CHARS } from "./drafts";

export type QueuedEdit = { queuedId: string; text: string; extras: ComposeExtras };
export type QueuedEdits = Record<string, QueuedEdit>;

export const QUEUED_EDITS_KEY = "rustcode.queuedEdits";
const MAX_SAVED_CHARS = 1024 * 1024;

export function parseQueuedEdits(raw: string | null): QueuedEdits {
  if (!raw) return {};
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) return {};
    return Object.fromEntries(
      entries.filter((entry): entry is [string, QueuedEdit] => {
        if (!Array.isArray(entry) || typeof entry[0] !== "string") return false;
        const edit = entry[1];
        return (
          typeof edit?.queuedId === "string" &&
          typeof edit.text === "string" &&
          Array.isArray(edit.extras?.attachments) &&
          Array.isArray(edit.extras?.links)
        );
      }),
    );
  } catch {
    return {};
  }
}

export function persistableQueuedEdits(edits: QueuedEdits): string | null {
  const saved: string[] = [];
  let remaining = MAX_SAVED_CHARS - 2;
  for (const entry of Object.entries(edits).reverse()) {
    if (entry[1].text.length > MAX_DRAFT_CHARS) continue;
    const json = JSON.stringify(entry);
    if (json.length + 1 > remaining) continue;
    saved.push(json);
    remaining -= json.length + 1;
  }
  return saved.length ? `[${saved.reverse().join(",")}]` : null;
}
