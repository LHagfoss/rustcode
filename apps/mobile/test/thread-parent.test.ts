/**
 * The parent a host records on a thread (`RemoteSessionInfo.parent`, from
 * `_meta.rustcode.parent`): a delegate folds under the thread that started it,
 * while a fork and a side chat keep a row of their own. A host that predates
 * the field, and a relationship this client does not know, are both read as a
 * top-level thread rather than as an error.
 */
import { describe, expect, it } from 'vitest';

import {
  buildThreadList,
  threadListCount,
  threadRow,
  type ThreadRow,
} from '@/features/thread-list/thread-list';
import type { ThreadInfo } from '@/remote/protocol';
import { decodeFrame } from '@/remote/wire';

const NOW = Date.parse('2026-08-22T12:00:00Z');

/** One shared thread as a host sends it, in the protocol's v1 session names. */
function wireThread(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: 'thread-1',
    registration_epoch: 3,
    title: 'Fix the parser',
    workspace: '/Users/dev/parser',
    model: 'gpt-5.5',
    activity: 'idle',
    attention: { approval: false, question: false },
    health: 'live',
    ...overrides,
  };
}

/** The decoded threads of one `list_threads`-style answer. */
function listed(threads: Record<string, unknown>[]): ThreadInfo[] {
  const frame = decodeFrame({
    kind: 'response',
    protocol_version: 1,
    request_id: 'req-threads',
    result: { type: 'threads', gateway_id: 'gw-test', subscribed: true, threads },
  });
  if (frame.kind !== 'response' || frame.response.result.type !== 'threads') {
    throw new Error('expected a threads result');
  }
  return frame.response.result.threads;
}

function rows(threads: ThreadInfo[]): ThreadRow[] {
  return threads.map((thread) => threadRow(thread, NOW));
}

describe('the parent a host sends', () => {
  it('decodes a delegate in the v1 session names', () => {
    const [thread] = listed([
      wireThread({ parent: { session_id: 'parent-1', relationship: 'delegate' } }),
    ]);
    expect(thread?.parent).toEqual({ threadId: 'parent-1', relationship: 'delegate' });
    expect(rows([thread!])[0]?.parentThreadId).toBe('parent-1');
  });

  it('decodes it in the thread names this client asks for', () => {
    const [thread] = listed([
      wireThread({
        thread_id: 'thread-1',
        parent: { thread_id: 'parent-1', relationship: 'delegate' },
      }),
    ]);
    expect(thread?.parent).toEqual({ threadId: 'parent-1', relationship: 'delegate' });
  });

  it('keeps a fork and a side chat as threads of their own', () => {
    const [fork] = listed([
      wireThread({ parent: { session_id: 'parent-1', relationship: 'fork' } }),
    ]);
    const [chat] = listed([
      wireThread({ parent: { session_id: 'parent-1', relationship: 'side_chat' } }),
    ]);
    expect(fork?.parent?.relationship).toBe('fork');
    expect(chat?.parent?.relationship).toBe('side_chat');
    expect(rows([fork!, chat!]).map((row) => row.parentThreadId)).toEqual([undefined, undefined]);
  });

  it('reads a relationship it does not know as unknown, and folds nothing', () => {
    const [thread] = listed([
      wireThread({ parent: { session_id: 'parent-1', relationship: 'sub_agent' } }),
    ]);
    expect(thread?.parent?.relationship).toBe('unknown');
    expect(rows([thread!])[0]?.parentThreadId).toBeUndefined();
  });

  it('reads a missing parent, and a parent with no id, as a top-level thread', () => {
    const [top, nameless] = listed([
      wireThread({ session_id: 'top' }),
      wireThread({ session_id: 'nameless', parent: { relationship: 'delegate' } }),
    ]);
    expect(top?.parent).toBeUndefined();
    expect(nameless?.parent).toBeUndefined();
    expect(rows([top!, nameless!]).map((row) => row.parentThreadId)).toEqual([undefined, undefined]);
  });
});

describe('folding what the host sent', () => {
  const parent = wireThread({ session_id: 'parent', title: 'Rework the sidebar' });
  const child = wireThread({
    session_id: 'child',
    title: 'Rewrite the rows',
    parent: { session_id: 'parent', relationship: 'delegate' },
  });

  it('folds a delegate under its parent, and counts it', () => {
    const list = buildThreadList(rows(listed([parent, child])), NOW);
    expect(threadListCount(list)).toBe(2);
    expect(list.projects).toHaveLength(1);
    expect(list.projects[0]?.rows).toHaveLength(1);
    expect(list.projects[0]?.rows[0]?.delegates.map((row) => row.thread.threadId)).toEqual([
      'child',
    ]);
  });

  it('draws a fork on its own row beside its parent', () => {
    const fork = wireThread({
      session_id: 'fork',
      parent: { session_id: 'parent', relationship: 'fork' },
    });
    const list = buildThreadList(rows(listed([parent, fork])), NOW);
    expect(threadListCount(list)).toBe(2);
    expect(list.projects[0]?.rows).toHaveLength(2);
  });

  it('keeps a row for a delegate whose parent the host did not list', () => {
    const list = buildThreadList(rows(listed([child])), NOW);
    expect(threadListCount(list)).toBe(1);
    expect(list.projects[0]?.rows.map((row) => row.thread.threadId)).toEqual(['child']);
  });
});
