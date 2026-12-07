/**
 * What the pairing screen tells a person: the three steps on the Mac, and the
 * sentence a failed attempt earns. A wrong code and an unreachable Mac must not
 * read the same, and neither may suggest the other's fix.
 */
import { describe, expect, it } from 'vitest';

import {
  NETWORK_HINT,
  PAIRING_STEPS,
  isReachabilityFailure,
  pairingHint,
} from '@/features/pairing/onboarding';
import { PairingAddressError } from '@/pairing/address';
import { PairingParseError } from '@/pairing/parse';
import { RemoteClientError } from '@/remote/client';

describe('the pairing steps', () => {
  it('numbers them from one and mentions remote access and the code', () => {
    expect(PAIRING_STEPS.map((step) => step.index)).toEqual([1, 2, 3]);
    expect(PAIRING_STEPS[0]?.title).toContain('Mac');
    expect(PAIRING_STEPS[1]?.body).toContain('Remote access');
    expect(PAIRING_STEPS[1]?.body).toContain('/remote');
    expect(PAIRING_STEPS[2]?.title.toLowerCase()).toContain('scan');
  });
});

describe('a failed attempt', () => {
  it('points a wrong or used code at a fresh one on the Mac', () => {
    const hint = pairingHint(
      new RemoteClientError('rejected', 'pairing failed', { code: 'pairing_failed' }),
    );
    expect(hint.message).toContain('wrong, expired, or already used');
    expect(hint.hint).toContain('fresh one');
    // A fresh code is worked off by scanning one, not by pressing the same one again.
    expect(hint.action).toBe('scan');
  });

  it('puts an unreachable Mac on the same network or on NetBird', () => {
    const hint = pairingHint(new RemoteClientError('socket_error', 'connection refused'));
    expect(hint.hint).toBe(NETWORK_HINT);
    expect(hint.action).toBe('retry');
    for (const kind of ['timeout', 'connection_closed', 'handshake_rejected'] as const) {
      expect(pairingHint(new RemoteClientError(kind, 'gone')).hint).toBe(NETWORK_HINT);
      expect(isReachabilityFailure(new RemoteClientError(kind, 'gone'))).toBe(true);
    }
  });

  it('keeps the network hint off a failure a code caused', () => {
    const wrongCode = new RemoteClientError('rejected', 'no', { code: 'pairing_failed' });
    expect(pairingHint(wrongCode).hint).not.toBe(NETWORK_HINT);
    expect(isReachabilityFailure(wrongCode)).toBe(false);
    // A refusal with no code of its own is not a reachability failure either.
    expect(pairingHint(new RemoteClientError('rejected', 'no')).hint).toBeUndefined();
    expect(pairingHint(new RemoteClientError('protocol', 'bad frame')).hint).toBeUndefined();
  });

  it('gives the gateway’s own failures their own sentence and no action', () => {
    const stopping = pairingHint(
      new RemoteClientError('rejected', 'stopping', { code: 'shutting_down' }),
    );
    expect(stopping.action).toBe('none');
    expect(stopping.hint).toContain('remote access');
    const internal = pairingHint(
      new RemoteClientError('rejected', 'boom', { code: 'internal' }),
    );
    expect(internal.action).toBe('none');
    expect(internal.hint).toContain('gateway log');
  });

  it('says what to update when the Mac speaks another version', () => {
    const hint = pairingHint(new PairingParseError('wrong_version', 'That code is version 2.'));
    expect(hint.message).toContain('version 2');
    expect(hint.action).toBe('none');
    const host = pairingHint(
      new RemoteClientError('rejected', 'no', { code: 'unsupported_version' }),
    );
    expect(host.hint).toContain('Update');
  });

  it('explains the address format when the address cannot be dialled', () => {
    const hint = pairingHint(new PairingAddressError('invalid_host', 'Enter an address like 1.2.3.4:5'));
    expect(hint.message).toContain('address');
    expect(hint.hint).toContain(':17879');
  });

  it('asks for the eight digits when the code is short', () => {
    const hint = pairingHint(new PairingParseError('invalid_code', 'The code is eight digits'));
    expect(hint.hint).toContain('eight digits');
  });

  it('tells a rate-limited user to wait instead of retrying at once', () => {
    const hint = pairingHint(
      new RemoteClientError('rejected', 'slow down', { code: 'rate_limited', retryAfterSecs: 30 }),
    );
    expect(hint.action).toBe('none');
    expect(hint.hint).toContain('Wait');
  });

  it('has a sentence for an error it does not know', () => {
    const hint = pairingHint(new Error('something odd'));
    expect(hint.message).toBe('something odd');
    expect(hint.action).toBe('none');
    expect(pairingHint('nonsense').action).toBe('none');
  });
});
