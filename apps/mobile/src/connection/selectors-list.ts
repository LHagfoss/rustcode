/**
 * The thread list's view of the connection: the pill beside the host name, how
 * much of the list there is to show, and the sentence a failure deserves.
 *
 * Pure functions of `ConnectionState`, so the screen is a mapping and the
 * wording is unit-tested (`test/thread-list-selectors.test.ts`).
 */
import { SEALED_REFUSED } from '@/remote/client';

import type { ConnectionFailure, ConnectionPhase, ConnectionState } from './store';

export type PillTone = 'neutral' | 'ok' | 'warn' | 'bad';

export interface ConnectionPill {
  label: string;
  tone: PillTone;
  /** The user can try again now, with `connection.retry()`. */
  retry: boolean;
}

/** Error codes after which reconnecting cannot help; pairing again does. */
const PAIRING_FAILURES = new Set(['unauthorized', 'revoked', 'pairing_failed', SEALED_REFUSED]);

type PillInput = Pick<ConnectionState, 'phase' | 'failure'> & {
  /** The Mac's own name, when the handshake named one. */
  hostName?: string;
};

/**
 * What the header says about the connection: one compact pill that is always
 * there, because "connected" is worth a word too. A ready connection names the
 * Mac it reached, so the pill and the title never disagree about which one.
 */
export function connectionPill(state: PillInput): ConnectionPill {
  switch (state.phase) {
    case 'ready': {
      const name = state.hostName?.trim() ?? '';
      return {
        label: name === '' ? 'Connected' : `Connected to ${name}`,
        tone: 'ok',
        retry: false,
      };
    }
    case 'idle':
      return { label: 'Not connected', tone: 'neutral', retry: false };
    case 'connecting':
      return { label: 'Connecting', tone: 'neutral', retry: false };
    case 'authenticating':
      return { label: 'Signing in', tone: 'neutral', retry: false };
    case 'reconnecting':
      return { label: 'Reconnecting', tone: 'warn', retry: true };
    case 'failed': {
      const code = state.failure?.code;
      if (code !== undefined && PAIRING_FAILURES.has(code)) {
        return { label: 'Pair again', tone: 'bad', retry: false };
      }
      return { label: 'Not connected', tone: 'bad', retry: true };
    }
  }
}

/** How much of the list the screen can show. */
export type ListAvailability = 'loading' | 'ready' | 'offline';

/**
 * Whether a retry the user asked for has settled. A pull-to-refresh while
 * offline only asks the connection to try again; its spinner stays until the
 * attempt is ready or has given up, instead of retracting at once.
 */
export function retrySettled(phase: ConnectionPhase): boolean {
  return phase === 'ready' || phase === 'failed' || phase === 'idle';
}

export function listAvailability(state: Pick<ConnectionState, 'phase'>): ListAvailability {
  switch (state.phase) {
    case 'ready':
      return 'ready';
    case 'idle':
    case 'connecting':
    case 'authenticating':
      return 'loading';
    case 'reconnecting':
    case 'failed':
      return 'offline';
  }
}

/**
 * Why the connection stopped, in words a person can act on. The host's own
 * message is kept when it is specific; the codes that need pairing get the
 * sentence that says so, because "reconnecting" would be a lie.
 */
export function failureMessage(failure?: ConnectionFailure): string {
  switch (failure?.code) {
    case 'unauthorized':
    case 'revoked':
    case 'pairing_failed':
      return 'The Mac no longer accepts this device. Pair it again with a fresh code.';
    case SEALED_REFUSED:
      return failure.message?.trim() || 'The Mac holds another key now. Pair this phone again.';
    case 'unsupported_version':
      return 'The Mac speaks another protocol version. Update the app and the Mac.';
    case 'busy':
      return 'The Mac is at its connection limit. Try again in a moment.';
    default:
      break;
  }
  const message = failure?.message?.trim();
  return message ? message : 'The Mac is not reachable right now.';
}
