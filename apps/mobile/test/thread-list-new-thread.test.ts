/**
 * What the new-thread screen tells the user when the Mac refuses. The host's
 * own message wins for `invalid_request`, because only the Mac knows its roots;
 * the codes below are the ones whose wording would otherwise be useless.
 */
import { describe, expect, it } from 'vitest';

import { ConnectionActionError } from '@/connection/manager';
import {
  createdThreadRoute,
  firstPrompt,
  newThreadMessage,
} from '@/features/new-thread/new-thread';
import { RemoteClientError } from '@/remote/client';

describe('first prompt', () => {
  it('is nothing at all when the field is blank', () => {
    expect(firstPrompt('   ')).toBeUndefined();
    expect(firstPrompt('')).toBeUndefined();
  });

  it('is the trimmed text otherwise', () => {
    expect(firstPrompt('  Fix the parser\n')).toBe('Fix the parser');
  });
});

describe('refusals', () => {
  it('keeps the host message for a folder it will not allow', () => {
    const refusal = new RemoteClientError('rejected', 'folder /etc is outside the home folder', {
      code: 'invalid_request',
    });
    expect(newThreadMessage(refusal)).toBe('folder /etc is outside the home folder');
  });

  it('tells an old Mac to update instead of showing an operation name', () => {
    const refusal = new RemoteClientError('rejected', 'operation not supported', {
      code: 'unsupported_operation',
    });
    expect(newThreadMessage(refusal)).toContain('Update RustCode on the Mac');
  });

  it('explains a slow owner and a busy host', () => {
    const slow = new RemoteClientError('timeout', 'the host did not answer in time');
    expect(newThreadMessage(slow)).toContain('did not answer in time');

    const unavailable = new RemoteClientError('rejected', 'owner gone', {
      code: 'owner_unavailable',
    });
    expect(newThreadMessage(unavailable)).toContain('could not start the thread in time');
  });

  it('says the connection dropped, and points at the home screen', () => {
    const closed = new RemoteClientError('connection_closed', 'socket closed');
    expect(newThreadMessage(closed)).toContain('Reconnect on the home screen');
  });

  it('explains a request the app could not send at all', () => {
    expect(newThreadMessage(new ConnectionActionError('not_connected', 'not connected'))).toContain(
      'not connected to the Mac',
    );
  });

  it('falls back to whatever the error says', () => {
    expect(newThreadMessage(new Error('something odd'))).toBe('something odd');
    expect(newThreadMessage('a string, not an error')).toBe('The Mac did not answer. Try again.');
  });
});

describe('the route of a created thread', () => {
  it('opens the thread with nothing else when the prompt went out', () => {
    expect(createdThreadRoute({ threadId: 'thread-new' }, 'Fix the parser')).toEqual({
      pathname: '/thread/[id]',
      params: { id: 'thread-new' },
    });
  });

  it('carries the reason and the unsent text when the prompt did not go out', () => {
    const route = createdThreadRoute(
      {
        threadId: 'thread-new',
        promptError: new RemoteClientError('rejected', 'a turn is already running', {
          code: 'busy',
        }),
      },
      'Fix the parser',
    );
    expect(route.params).toEqual({
      id: 'thread-new',
      notice:
        'The thread was created, but its first prompt was not sent. The Mac is busy. Try again in a moment.',
      draft: 'Fix the parser',
    });
  });
});
