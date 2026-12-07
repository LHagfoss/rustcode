/**
 * Relay routes as the app stores them: `rustcode-relay://host:port`, the form
 * a host reports in its handshake `routes` and a QR code's `relay` field.
 * No imports, so the codecs and the route list can use it without a cycle.
 */
export const RELAY_SCHEME = 'rustcode-relay';

/** The relay's port when a route names none (`rc remote relay`'s default). */
export const DEFAULT_RELAY_PORT = 17880;

/** Whether `address` is a relay route rather than a `host:port` to dial directly. */
export function isRelayAddress(address: string): boolean {
  return address.trim().toLowerCase().startsWith(`${RELAY_SCHEME}://`);
}

/**
 * The relay's `host:port` in a route, or `undefined` when it is not one.
 * Mirrors the engine's `route_target`: no path, no query, a host required.
 */
export function relayTarget(address: string): string | undefined {
  if (!isRelayAddress(address)) return undefined;
  const rest = address.trim().slice(RELAY_SCHEME.length + 3);
  if (!rest || /[?/#\s@]/.test(rest)) return undefined;
  let host: string;
  let portText: string | undefined;
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close < 0) return undefined;
    host = rest.slice(1, close);
    const tail = rest.slice(close + 1);
    if (tail.startsWith(':')) portText = tail.slice(1);
    else if (tail) return undefined;
  } else {
    const parts = rest.split(':');
    if (parts.length > 2) return undefined;
    host = parts[0] ?? '';
    portText = parts[1];
  }
  if (!host) return undefined;
  let port = DEFAULT_RELAY_PORT;
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText)) return undefined;
    port = Number(portText);
    if (port < 1 || port > 65535) return undefined;
  }
  const shown = host.includes(':') ? `[${host.toLowerCase()}]` : host.toLowerCase();
  return `${shown}:${port}`;
}

/** The canonical route for a relay address, or `undefined` when it is not one. */
export function normaliseRelayAddress(address: string): string | undefined {
  const target = relayTarget(address);
  return target ? `${RELAY_SCHEME}://${target}` : undefined;
}

/** Relay routes, canonical, each once, in the order given; anything else dropped. */
export function relayAddresses(addresses: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const entry of addresses) {
    if (typeof entry !== 'string') continue;
    const canonical = normaliseRelayAddress(entry);
    if (canonical && !out.includes(canonical)) out.push(canonical);
  }
  return out;
}
