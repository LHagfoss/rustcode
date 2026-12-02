/**
 * The routes of one saved host, in the order the app tries them.
 *
 * A Mac answers on its LAN, on a mesh VPN such as NetBird or Tailscale, and
 * by its `.local` name, and a phone usually reaches only some of them. A host
 * keeps every address it learned — from the QR code, its fallbacks, Bonjour
 * and the handshake — so pairing once is enough to reconnect on another
 * network. `address` stays the route dialled first; `routes` is the whole
 * ordered list.
 */
import type { HostRoute, HostRouteKind } from '@/remote/protocol';

import { candidateAddresses, parseAddress } from '@/pairing/address';
import { isRelayAddress, relayAddresses } from '@/remote/relay-address';

const KNOWN_KINDS: readonly HostRouteKind[] = ['lan', 'vpn', 'hostname', 'public'];

/** Whether a value is a route kind this build knows. */
export function isRouteKind(value: unknown): value is HostRouteKind {
  return typeof value === 'string' && KNOWN_KINDS.includes(value as HostRouteKind);
}

/**
 * Which kind an address is, when the host did not say. A `100.64.0.0/10`
 * address is a mesh VPN; a private IPv4 address or a `.local` (or bare) name
 * is the LAN; anything else is public.
 */
export function classifyAddress(address: string): HostRouteKind {
  let host: string;
  try {
    host = parseAddress(address).host;
  } catch {
    return 'unknown';
  }
  const name = host.replace(/\.$/, '').toLowerCase();
  if (name !== '' && !/^[0-9.]+$/.test(name) && !name.includes(':')) {
    if (name.endsWith('.local')) return 'hostname';
    if (!name.includes('.')) return 'lan';
    return 'public';
  }
  if (name.includes(':')) return 'unknown';
  const octets = name.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part))) return 'unknown';
  const [first, second] = octets;
  if (first === 100 && (second ?? 0) >= 64 && (second ?? 0) < 128) return 'vpn';
  if (first === 10) return 'lan';
  if (first === 192 && second === 168) return 'lan';
  if (first === 172 && (second ?? 0) >= 16 && (second ?? 0) < 32) return 'lan';
  if (first === 127 || first === 169) return 'lan';
  return 'public';
}

/** Routes for a primary address and its fallbacks, in that order. */
export function routesFrom(
  primary: string | undefined,
  alternates: readonly string[] = [],
): HostRoute[] {
  return candidateAddresses(primary, alternates).map((address) => ({
    address,
    kind: classifyAddress(address),
  }));
}

/** Every address of a route list, in order, as `candidateAddresses` returns. */
export function addressesOf(routes: readonly HostRoute[] | undefined): string[] {
  if (!routes || routes.length === 0) return [];
  return candidateAddresses(
    routes[0]?.address,
    routes.slice(1).map((route) => route.address),
  );
}

/**
 * Merges routes, keeping the order they are given in: entries of `existing`
 * first, then addresses only `incoming` names. An address is kept once and an
 * entry whose kind is now known is upgraded. Pass the host's own list as
 * `existing` when its order should win.
 */
export function mergeRoutes(
  existing: readonly HostRoute[],
  incoming: readonly HostRoute[] = [],
): HostRoute[] {
  const byAddress = new Map<string, HostRoute>();
  for (const route of [...existing, ...incoming]) {
    const [address] = candidateAddresses(route.address);
    if (!address) continue;
    const kind = isRouteKind(route.kind) ? route.kind : classifyAddress(address);
    const known = byAddress.get(address);
    if (!known) {
      byAddress.set(address, { address, kind });
      continue;
    }
    // A host that names its kind wins over the guess from the address alone.
    if (known.kind === 'unknown' && kind !== 'unknown') known.kind = kind;
  }
  return [...byAddress.values()];
}

/**
 * Moves the route that answered to the front, keeping the others behind it.
 * The address is tried first on the next connect, before better-ranked routes
 * are probed again.
 */
export function promoteRoute(
  routes: readonly HostRoute[],
  worked: string,
): HostRoute[] {
  const [address] = candidateAddresses(worked);
  if (!address) return [...routes];
  const existing = routes.find((route) => route.address === address);
  const promoted: HostRoute = existing ?? { address, kind: classifyAddress(address) };
  return [promoted, ...routes.filter((route) => route.address !== address)];
}

/**
 * The relay routes among a host's reported routes (kind `relay`, or an
 * address in the `rustcode-relay://` form), canonical and each once. They are
 * kept apart from the direct routes: they are not `host:port` addresses and
 * are only ever dialled last.
 */
export function relayRoutesOf(routes: readonly HostRoute[] | undefined): string[] {
  if (!routes) return [];
  return relayAddresses(
    routes
      .filter((route) => route.kind === 'relay' || isRelayAddress(route.address))
      .map((route) => route.address),
  );
}

/** Merges relay routes: `incoming` first, then the ones only `existing` names. */
export function mergeRelays(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): string[] {
  return relayAddresses([...(incoming ?? []), ...(existing ?? [])]);
}

/**
 * Every route of one host in the order the app dials them: the direct
 * routes (LAN, VPN, name, public) first, then its relays. A relay is dialled
 * only for a host with a `sealed_key`, so nothing crosses it in the clear,
 * and only once the host took this device's key, since a relay lets through
 * only the keys the host lists.
 */
export function dialOrder(input: {
  direct: readonly string[];
  relays?: readonly string[];
  sealedKey?: string;
  keyAuth?: boolean;
}): string[] {
  const direct = input.direct.filter((address) => !isRelayAddress(address));
  if (!input.sealedKey || !input.keyAuth) return direct;
  return [...direct, ...relayAddresses(input.relays ?? [])];
}
