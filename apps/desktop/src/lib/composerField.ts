export interface FieldEdit {
  from: number;
  to: number;
  insert: string;
}

/** The composer's message field: a textarea, or the rich editor's element answering as one. */
export interface ComposerFieldElement extends HTMLElement {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  setSelectionRange(start: number, end: number): void;
  /** Present on the rich field: applies edits as one undoable step. */
  applyEdits?(edits: readonly FieldEdit[], caret?: number): void;
}

/** Where `offset` lands once `edits` (in order, not overlapping) are made. */
export function offsetAfter(offset: number, edits: readonly FieldEdit[]): number {
  let shift = 0;
  for (const edit of edits) {
    if (edit.from > offset) break;
    if (edit.to > offset) return edit.from + shift + edit.insert.length;
    shift += edit.insert.length - (edit.to - edit.from);
  }
  return offset + shift;
}

/** Edits the field as typing would, so undo takes it back. */
export function editField(el: ComposerFieldElement, edits: readonly FieldEdit[], caret?: number): void {
  if (el.applyEdits) {
    el.applyEdits(edits, caret);
    return;
  }
  const start = caret ?? offsetAfter(el.selectionStart, edits);
  const end = caret ?? offsetAfter(el.selectionEnd, edits);
  for (const edit of [...edits].reverse()) {
    el.setSelectionRange(edit.from, edit.to);
    if (edit.insert) document.execCommand("insertText", false, edit.insert);
    else if (edit.to > edit.from) document.execCommand("delete");
  }
  el.setSelectionRange(start, end);
}

export function focusedDraftField() {
  return document.activeElement?.closest<ComposerFieldElement | HTMLInputElement>(
    "[data-rc-field], [data-rc-answer]",
  );
}

/** The composer's field on screen, the desktop's or the phone layout's. */
export function composerField(): ComposerFieldElement | null {
  return (
    document.querySelector<ComposerFieldElement>("[data-rc-composer] [data-rc-field]") ??
    document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
  );
}
