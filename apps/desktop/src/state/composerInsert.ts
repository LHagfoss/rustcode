import { composerField } from "../lib/composerField";
import { appendToDraft } from "../lib/reviewFeedback";
import { composerKey } from "./setupDrafts";
import { type AppState, setDraft, setQueuedEditText, useApp } from "./store";

export function composerText(s: AppState, key = composerKey(s.selectedId ?? undefined, s.pendingSetup)) {
  return s.queuedEdits[key]?.text ?? s.editing[key]?.text ?? s.drafts[key] ?? "";
}

export function setComposerText(key: string, text: string) {
  const { queuedEdits, editing } = useApp.getState();
  const queued = queuedEdits[key];
  const edit = editing[key];
  if (queued) setQueuedEditText(key, queued.queuedId, text);
  else if (edit) useApp.setState({ editing: { ...editing, [key]: { ...edit, text } } });
  else setDraft(key, text);
}

/**
 * Puts `addition` into the open thread's composer, after what it already holds, and puts the
 * caret at its end. The user reads, edits and sends it.
 */
export function appendToComposer(addition: string): void {
  if (!addition) return;
  const s = useApp.getState();
  const key = composerKey(s.selectedId ?? undefined, s.pendingSetup);
  setComposerText(key, appendToDraft(composerText(s, key), addition));
  requestAnimationFrame(() => {
    const field = composerField();
    if (!field) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  });
}
