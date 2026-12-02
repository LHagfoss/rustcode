/**
 * What the Macs screen says about each saved host.
 *
 * The connection store keeps the identity of the host that last answered until
 * the next handshake completes, so a row cannot be read from `gatewayId` alone:
 * while the app dials another Mac the old one would still look connected. These
 * functions are pure, so the screen is a mapping and the wording is tested.
 */
import type { ConnectionPhase } from '@/connection/store';
import type { HostSummary } from '@/hosts/types';

export type HostStatus =
  | 'needs-pairing'
  | 'expired'
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'idle';

/** What the connection holds while the hosts screen renders. */
export interface HostStatusInput {
  phase: ConnectionPhase;
  gatewayId?: string;
  address?: string;
}

/** Whether the pairing's `expiresAt` has passed. Unparseable stays unknown. */
export function pairingExpired(
  host: Pick<HostSummary, 'expiresAt'>,
  now: number,
): boolean {
  if (!host.expiresAt) return false;
  const at = Date.parse(host.expiresAt);
  return Number.isFinite(at) && at <= now;
}

/** What one saved host's row says. */
export function hostStatus(
  host: Pick<HostSummary, 'gatewayId' | 'address' | 'needsPairing' | 'expiresAt'>,
  state: HostStatusInput,
  now: number,
): HostStatus {
  if (host.needsPairing) return 'needs-pairing';
  if (pairingExpired(host, now)) return 'expired';
  // Only a ready connection under this host's own id has answered for it.
  if (state.phase === 'ready' && state.gatewayId === host.gatewayId) return 'connected';
  // Anything else is about the address the app is dialling now, if it is this one.
  if (state.address !== host.address) return 'idle';
  switch (state.phase) {
    case 'connecting':
    case 'authenticating':
      return 'connecting';
    case 'reconnecting':
      return 'reconnecting';
    default:
      return 'idle';
  }
}

export interface HostBadge {
  label: string;
  tone: 'neutral' | 'ok' | 'warn' | 'bad';
}

/** The badge beside the host's name, absent when the row has nothing to say. */
export function hostBadge(status: HostStatus): HostBadge | undefined {
  switch (status) {
    case 'needs-pairing':
      return { label: 'Pair again', tone: 'warn' };
    case 'expired':
      return { label: 'Expired', tone: 'warn' };
    case 'connected':
      return { label: 'Connected', tone: 'ok' };
    case 'connecting':
      return { label: 'Connecting', tone: 'neutral' };
    case 'reconnecting':
      return { label: 'Reconnecting', tone: 'warn' };
    case 'idle':
      return undefined;
  }
}

/**
 * The host a refused token is filed under: the one the app dialled, even when
 * the store still carries the identity of the host that answered before it.
 */
export function refusedGatewayId(
  state: { gatewayId?: string },
  dialledGatewayId: string | undefined,
): string | undefined {
  return dialledGatewayId ?? state.gatewayId;
}
