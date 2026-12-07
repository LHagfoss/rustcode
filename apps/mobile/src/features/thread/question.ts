/**
 * Choosing an answer to a pending question.
 *
 * The contract identifies a question's options by their label, and accepts a
 * custom answer for every question (nothing says whether custom text is
 * allowed). `multiple` decides whether more than one option may be picked.
 * Keeping this out of the card keeps the rule testable.
 */
import type { Question, QuestionAnswer } from '@/remote/protocol';

/**
 * The selection after tapping one option: a single-choice question replaces
 * its answer (and tapping the same one clears it), a multiple-choice one
 * toggles the option.
 */
export function toggledSelection(
  question: Question,
  selection: readonly string[],
  label: string,
): string[] {
  const known = selection.filter((entry) =>
    question.options.some((option) => option.label === entry),
  );
  if (!question.multiple) {
    return known.length === 1 && known[0] === label ? [] : [label];
  }
  return known.includes(label)
    ? known.filter((entry) => entry !== label)
    : [...known, label];
}

/**
 * What Send would answer with, or `null` when nothing is chosen yet. Custom
 * text wins over picked options: it is the answer the user took the trouble
 * to write.
 */
export function answerFor(
  question: Question,
  selection: readonly string[],
  customText: string,
): QuestionAnswer | null {
  const custom = customText.trim();
  if (custom !== '') return { type: 'custom', text: custom };
  const picked = selection.filter((entry) =>
    question.options.some((option) => option.label === entry),
  );
  if (picked.length === 0) return null;
  return { type: 'selected', options: question.multiple ? picked : picked.slice(0, 1) };
}
