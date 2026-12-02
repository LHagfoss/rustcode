/**
 * The Macs screen maps stored hosts and the connection state to one row each.
 * The interesting cases are the ones the store cannot tell apart on its own: a
 * token refused by a host the app just dialled while the store still names the
 * previous one, or a pairing whose `expiresAt` has passed.
 */
import { describe, expect, it } from 'vitest';

import type { ConnectionPhase } from '@/connection/store';
import {
  hostBadge,
  hostStatus,
  pairingExpired,
  refusedGatewayId,
} from '@/features/hosts/host-status';

const host = {
  gatewayId: 'gw-1',
  address: '100.92.13.44:17879',
  expiresAt: '2026-08-22T09:15:00Z',
};

const NOW = Date.parse('2026-08-01T00:00:00Z');

function status(
  overrides: Partial<typeof host> & { needsPairing?: boolean } = {},
  state: { phase: ConnectionPhase; gatewayId?: string; address?: string },
  now = NOW,
) {
  return hostStatus({ ...host, ...overrides }, state, now);
}

describe('saved host status', () => {
  it('shows a host as connected only when the ready connection is that host', () => {
    expect(status({}, { phase: 'ready', gatewayId: 'gw-1' })).toBe('connected');
    // The store still names the host that answered before the app dialled another.
    expect(
      status({}, { phase: 'connecting', gatewayId: 'gw-1', address: '10.9.9.9:17879' }),
    ).toBe('idle');
  });

  it('follows the address the app is dialling, not the identity it holds', () => {
    expect(status({}, { phase: 'connecting', gatewayId: 'gw-0', address: host.address })).toBe(
      'connecting',
    );
    expect(
      status({}, { phase: 'authenticating', gatewayId: 'gw-0', address: host.address }),
    ).toBe('connecting');
    expect(
      status({}, { phase: 'reconnecting', gatewayId: 'gw-0', address: host.address }),
    ).toBe('reconnecting');
    expect(status({}, { phase: 'failed', gatewayId: 'gw-1', address: host.address })).toBe('idle');
  });

  it('puts pairing first, then an expired pairing', () => {
    expect(status({ needsPairing: true }, { phase: 'ready', gatewayId: 'gw-1' })).toBe(
      'needs-pairing',
    );
    expect(
      status({}, { phase: 'ready', gatewayId: 'gw-1' }, Date.parse('2026-09-01T00:00:00Z')),
    ).toBe('expired');
  });

  it('treats an unparseable expiry as unknown rather than expired', () => {
    expect(pairingExpired({ expiresAt: 'not a date' }, NOW)).toBe(false);
    expect(pairingExpired({ expiresAt: undefined }, NOW)).toBe(false);
    expect(pairingExpired({ expiresAt: '2026-07-01T00:00:00Z' }, NOW)).toBe(true);
  });

  it('labels each status, and says nothing for an idle host', () => {
    expect(hostBadge('connected')).toEqual({ label: 'Connected', tone: 'ok' });
    expect(hostBadge('needs-pairing')).toEqual({ label: 'Pair again', tone: 'warn' });
    expect(hostBadge('expired')).toEqual({ label: 'Expired', tone: 'warn' });
    expect(hostBadge('connecting')).toEqual({ label: 'Connecting', tone: 'neutral' });
    expect(hostBadge('reconnecting')).toEqual({ label: 'Reconnecting', tone: 'warn' });
    expect(hostBadge('idle')).toBeUndefined();
  });
});

describe('a refused token', () => {
  it('is filed under the host the app dialled, not the one the store still names', () => {
    expect(refusedGatewayId({ gatewayId: 'gw-old' }, 'gw-new')).toBe('gw-new');
    // A paired host with no identity yet still gets its refusal recorded.
    expect(refusedGatewayId({ gatewayId: undefined }, 'gw-new')).toBe('gw-new');
    expect(refusedGatewayId({ gatewayId: 'gw-old' }, undefined)).toBe('gw-old');
  });
});
