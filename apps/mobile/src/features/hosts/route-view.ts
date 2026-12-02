/**
 * How the screens name a host's routes and the one in use. Pure, so the
 * wording is tested without React Native.
 */
import type { HostRoute } from '@/remote/protocol';
import { isRelayAddress, relayTarget } from '@/remote/relay-address';

/** A host's direct routes with its relays after them, as the app dials them. */
export function routesWithRelays(
  routes: readonly HostRoute[],
  relays: readonly string[] | undefined,
): HostRoute[] {
  const known = new Set(routes.map((route) => route.address));
  return [
    ...routes,
    ...(relays ?? [])
      .filter((relay) => !known.has(relay))
      .map((address): HostRoute => ({ address, kind: 'relay' })),
  ];
}

/** A route's kind, in the words the Macs and settings screens show. */
export function routeKindLabel(kind: HostRoute['kind']): string {
  switch (kind) {
    case 'lan':
      return 'LAN';
    case 'vpn':
      return 'VPN';
    case 'hostname':
      return 'Name';
    case 'public':
      return 'Public';
    case 'relay':
      return 'Relay';
    default:
      return 'Address';
  }
}

/** The route's address as shown: a relay by its `host:port`. */
export function routeAddressLabel(address: string): string {
  return relayTarget(address) ?? address;
}

/** The route in use, as one line: `via relay host:port`, or the address. */
export function connectionRouteLabel(address: string): string {
  return isRelayAddress(address) ? `via relay ${routeAddressLabel(address)}` : address;
}
