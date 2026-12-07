import { readStorage, writeStorage } from "../lib/storage";
import type { ComposeExtras } from "./compose";
import { MAX_DRAFT_CHARS } from "./drafts";
import { queueStorage, readQueueStorage, updateQueueStorage } from "./queueStorage";

export type QueuedEdit = { queuedId: string; text: string; extras: ComposeExtras };
export type QueuedEdits = Record<string, QueuedEdit>;

export const QUEUED_EDITS_KEY = "rustcode.queuedEdits";
const MAX_SAVED_CHARS = 1024 * 1024;

export function parseQueuedEdits(raw: string | null): QueuedEdits {
  if (!raw) return {};
  try {
    return readQueuedEdits(JSON.parse(raw));
  } catch {
    return {};
  }
}

function readQueuedEdits(entries: unknown): QueuedEdits {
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

let lastSavedEdits: QueuedEdits | undefined;
let editsWrite = Promise.resolve(true);

export async function loadQueuedEditDrafts(): Promise<QueuedEdits | undefined> {
  const database = await queueStorage();
  if (!database) return undefined;
  const saved = await readQueueStorage(database, QUEUED_EDITS_KEY).catch(() => undefined);
  lastSavedEdits =
    saved === undefined ? parseQueuedEdits(readStorage(QUEUED_EDITS_KEY)) : readQueuedEdits(saved);
  return lastSavedEdits;
}

export function keepQueuedEditDrafts(edits: QueuedEdits): void {
  if (!lastSavedEdits) {
    writeStorage(QUEUED_EDITS_KEY, persistableQueuedEdits(edits));
    return;
  }
  editsWrite = editsWrite.then(async () => {
    const before = lastSavedEdits;
    if (before === edits) return true;
    const database = await queueStorage();
    if (!database) return false;
    const legacy = readStorage(QUEUED_EDITS_KEY);
    const kept = await updateQueueStorage(database, QUEUED_EDITS_KEY, (stored) => {
      if (stored === undefined || !before) return Object.entries(edits);
      const saved = readQueuedEdits(stored);
      for (const id of new Set([...Object.keys(before), ...Object.keys(edits)])) {
        const edit = edits[id];
        if (before[id] === edit) continue;
        if (edit) saved[id] = edit;
        else delete saved[id];
      }
      return Object.entries(saved);
    });
    if (kept) {
      lastSavedEdits = edits;
      if (legacy !== null && readStorage(QUEUED_EDITS_KEY) === legacy) writeStorage(QUEUED_EDITS_KEY, null);
    }
    return kept;
  });
}
