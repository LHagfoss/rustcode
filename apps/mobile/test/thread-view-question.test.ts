/**
 * A question's options are identified by their label, and custom text is
 * accepted for every question; `multiple` is what decides whether more than
 * one option may stand.
 */
import { describe, expect, it } from 'vitest';

import type { Question } from '@/remote/protocol';
import { answerFor, toggledSelection } from '@/features/thread/question';
import { actionErrorMessage } from '@/features/thread/errors';

function question(overrides: Partial<Question> = {}): Question {
  return {
    questionId: 'q1',
    header: 'Pick a branch',
    text: 'Which base?',
    options: [
      { label: 'main' },
      { label: 'develop', description: 'the integration branch' },
    ],
    multiple: false,
    position: 1,
    chainLength: 1,
    ...overrides,
  };
}

describe('question selection', () => {
  it('replaces the answer of a single-choice question, and clears it on a second tap', () => {
    const single = question();
    expect(toggledSelection(single, [], 'main')).toEqual(['main']);
    expect(toggledSelection(single, ['main'], 'develop')).toEqual(['develop']);
    expect(toggledSelection(single, ['main'], 'main')).toEqual([]);
  });

  it('toggles options of a multiple-choice question', () => {
    const multiple = question({ multiple: true });
    expect(toggledSelection(multiple, ['main'], 'develop')).toEqual(['main', 'develop']);
    expect(toggledSelection(multiple, ['main', 'develop'], 'main')).toEqual(['develop']);
  });

  it('drops a label the question does not offer', () => {
    expect(toggledSelection(question(), ['nonsense'], 'main')).toEqual(['main']);
    expect(toggledSelection(question({ multiple: true }), ['nonsense'], 'main')).toEqual(['main']);
  });
});

describe('question answer', () => {
  it('answers with the picked option', () => {
    expect(answerFor(question(), ['main'], '')).toEqual({
      type: 'selected',
      options: ['main'],
    });
  });

  it('keeps one option for a single-choice question and several for a multiple one', () => {
    expect(answerFor(question(), ['main', 'develop'], '')).toEqual({
      type: 'selected',
      options: ['main'],
    });
    expect(answerFor(question({ multiple: true }), ['main', 'develop'], '')).toEqual({
      type: 'selected',
      options: ['main', 'develop'],
    });
  });

  it('prefers a custom answer, trimmed', () => {
    expect(answerFor(question(), ['main'], '  release/1.2  ')).toEqual({
      type: 'custom',
      text: 'release/1.2',
    });
  });

  it('has no answer until something is picked or typed', () => {
    expect(answerFor(question(), [], '   ')).toBeNull();
    expect(answerFor(question(), ['nonsense'], '')).toBeNull();
  });
});

describe('action errors', () => {
  it('translates the codes a user can act on', () => {
    expect(actionErrorMessage({ code: 'busy', message: 'turn busy' })).toBe(
      'A turn is already running; steer it or queue the message instead.',
    );
    expect(actionErrorMessage({ code: 'no_turn' })).toBe('No turn is running on that thread.');
  });

  it("falls back to the host's own message, then to a plain line", () => {
    expect(actionErrorMessage({ code: 'something_new', message: 'nope' })).toBe('nope');
    expect(actionErrorMessage({ code: 'something_new' })).toBe('The request did not go through.');
    expect(actionErrorMessage(new Error('socket closed'))).toBe('socket closed');
    expect(actionErrorMessage(undefined)).toBe('The request did not go through.');
  });
});
