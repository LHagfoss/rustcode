/**
 * The `Origin` this app presents to the remote gateway.
 *
 * The gateway refuses a WebSocket request that carries no `Origin`, and it
 * accepts exactly one native origin rather than a web page's. A React Native
 * socket can set headers, so the app names itself here; this is the single
 * place the value lives.
 */
export const NATIVE_ORIGIN = 'rustcode-mobile://app';

/** The gateway's default port; a pairing QR code may name another. */
export const DEFAULT_GATEWAY_PORT = 17879;

/**
 * The WebSocket URL for a gateway address: `host:port`, a bare host, or a
 * `ws:`/`wss:`/`http:`/`https:` URL. The gateway has no TLS, so only plain
 * `ws:` is produced.
 */
export function gatewayUrl(address: string): string {
  const trimmed = address.trim();
  if (/^wss?:\/\//i.test(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    return `ws://${trimmed.replace(/^https?:\/\//i, '')}`;
  }
  if (/^[^/]+:\d+$/.test(trimmed)) return `ws://${trimmed}/`;
  return `ws://${trimmed}:${DEFAULT_GATEWAY_PORT}/`;
}
