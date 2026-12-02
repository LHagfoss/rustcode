/**
 * What the home screen says about the connection: the pill beside the Mac's
 * name, whether the list is loading, ready or offline, and the sentence a
 * failure deserves. A failed handshake because the token was revoked must
 * point at pairing, not at "reconnecting".
 */
import { describe, expect, it } from 'vitest';

import {
  connectionPill,
  failureMessage,
  listAvailability,
  retrySettled,
} from '@/connection/selectors-list';
import type { ConnectionPhase } from '@/connection/store';

function pillFor(phase: ConnectionPhase, code?: string, hostName?: string) {
  return connectionPill({
    phase,
    failure: code === undefined ? undefined : { kind: 'protocol', message: 'failed', code },
    ...(hostName === undefined ? {} : { hostName }),
  });
}

describe('connection pill', () => {
  it('names the Mac it reached while the connection is ready', () => {
    expect(pillFor('ready', undefined, 'Studio')).toEqual({
      label: 'Connected to Studio',
      tone: 'ok',
      retry: false,
    });
  });

  it('still says connected when the handshake named no Mac', () => {
    expect(pillFor('ready')).toEqual({ label: 'Connected', tone: 'ok', retry: false });
    expect(pillFor('ready', undefined, '  ')).toEqual({
      label: 'Connected',
      tone: 'ok',
      retry: false,
    });
  });

  it('reports each step of a first attempt', () => {
    expect(pillFor('idle')).toEqual({ label: 'Not connected', tone: 'neutral', retry: false });
    expect(pillFor('connecting')).toEqual({ label: 'Connecting', tone: 'neutral', retry: false });
    expect(pillFor('authenticating')).toEqual({
      label: 'Signing in',
      tone: 'neutral',
      retry: false,
    });
  });

  it('offers retry while reconnecting and after it gave up', () => {
    expect(pillFor('reconnecting')).toEqual({ label: 'Reconnecting', tone: 'warn', retry: true });
    expect(pillFor('failed')).toEqual({ label: 'Not connected', tone: 'bad', retry: true });
  });

  it('points at pairing when the Mac no longer accepts this device', () => {
    for (const code of ['unauthorized', 'revoked', 'pairing_failed']) {
      expect(pillFor('failed', code)).toEqual({
        label: 'Pair again',
        tone: 'bad',
        retry: false,
      });
    }
  });
});

describe('list availability', () => {
  it('is loading until the host is ready, ready at ready, offline when it is not', () => {
    expect(listAvailability({ phase: 'idle' })).toBe('loading');
    expect(listAvailability({ phase: 'connecting' })).toBe('loading');
    expect(listAvailability({ phase: 'authenticating' })).toBe('loading');
    expect(listAvailability({ phase: 'ready' })).toBe('ready');
    expect(listAvailability({ phase: 'reconnecting' })).toBe('offline');
    expect(listAvailability({ phase: 'failed' })).toBe('offline');
  });
});

describe('pull to refresh while offline', () => {
  it('waits for the retry to settle instead of retracting at once', () => {
    // An attempt in progress keeps the spinner turning.
    expect(retrySettled('connecting')).toBe(false);
    expect(retrySettled('authenticating')).toBe(false);
    expect(retrySettled('reconnecting')).toBe(false);
    // Ready or given up: there is nothing left to wait for.
    expect(retrySettled('ready')).toBe(true);
    expect(retrySettled('failed')).toBe(true);
    expect(retrySettled('idle')).toBe(true);
  });
});

describe('failure messages', () => {
  it('says pair again for a refused token and update for a version mismatch', () => {
    expect(failureMessage({ kind: 'protocol', message: 'nope', code: 'unauthorized' })).toContain(
      'Pair it again',
    );
    expect(failureMessage({ kind: 'protocol', message: 'nope', code: 'revoked' })).toContain(
      'Pair it again',
    );
    expect(
      failureMessage({ kind: 'protocol', message: 'nope', code: 'unsupported_version' }),
    ).toContain('protocol version');
  });

  it('keeps the host message when it is specific', () => {
    expect(failureMessage({ kind: 'network', message: 'connection refused' })).toBe(
      'connection refused',
    );
  });

  it('has a sentence for a failure with nothing in it', () => {
    expect(failureMessage(undefined)).toBe('The Mac is not reachable right now.');
    expect(failureMessage({ kind: 'network', message: '   ' })).toBe(
      'The Mac is not reachable right now.',
    );
  });
});
