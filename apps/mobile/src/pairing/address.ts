/**
 * The address of a gateway, in the one shape the app stores and dials.
 *
 * The QR code always carries `host:port`. Manual entry is more forgiving: a
 * `ws://` prefix, a trailing slash, or a bare host on the gateway's default
 * port are accepted, because that is what people type. Anything a socket
 * cannot dial is refused with a reason the form can show.
 */
import { DEFAULT_GATEWAY_PORT } from '@/remote/origin';

export interface HostAddress {
  host: string;
  port: number;
}

export type AddressParseError =
  | 'empty'
  | 'invalid_port'
  | 'invalid_host';

export class PairingAddressError extends Error {
  readonly reason: AddressParseError;

  constructor(reason: AddressParseError, message: string) {
    super(message);
    this.name = 'PairingAddressError';
    this.reason = reason;
  }
}

const SCHEMES = ['ws://', 'wss://', 'http://', 'https://'];

/**
 * Parses `host:port`, `[v6]:port`, the same with a scheme, or a bare host on
 * `defaultPort`. A port is required when one is written; a bare IPv6 address
 * without brackets cannot be told from `host:port` and is refused.
 */
export function parseAddress(
  text: string,
  defaultPort: number = DEFAULT_GATEWAY_PORT,
): HostAddress {
  let rest = text.trim();
  if (!rest) throw new PairingAddressError('empty', 'Enter the address shown on the Mac');

  for (const scheme of SCHEMES) {
    if (rest.toLowerCase().startsWith(scheme)) {
      rest = rest.slice(scheme.length);
      break;
    }
  }
  const slash = rest.indexOf('/');
  if (slash >= 0) rest = rest.slice(0, slash);
  if (!rest) throw new PairingAddressError('empty', 'Enter the address shown on the Mac');

  let host: string;
  let portText: string | undefined;
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close < 0) throw new PairingAddressError('invalid_host', 'Close the IPv6 address with ]');
    host = rest.slice(1, close);
    const tail = rest.slice(close + 1);
    if (tail.startsWith(':')) portText = tail.slice(1);
    else if (tail) throw new PairingAddressError('invalid_host', 'That address is malformed');
  } else {
    const parts = rest.split(':');
    if (parts.length === 1) {
      host = parts[0] ?? '';
    } else if (parts.length === 2) {
      host = parts[0] ?? '';
      portText = parts[1];
    } else {
      throw new PairingAddressError(
        'invalid_host',
        'Put an IPv6 address in brackets, as in [fe80::1]:17879',
      );
    }
  }

  if (!host || /\s/.test(host)) {
    throw new PairingAddressError('invalid_host', 'That address is not a host');
  }

  let port = defaultPort;
  if (portText !== undefined) {
    const parsed = Number(portText);
    if (!/^\d+$/.test(portText) || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new PairingAddressError('invalid_port', 'The port must be a number from 1 to 65535');
    }
    port = parsed;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PairingAddressError('invalid_port', 'The port must be a number from 1 to 65535');
  }

  return { host, port };
}

/** `host:port`, with an IPv6 host in brackets. The canonical stored form. */
export function formatAddress(address: HostAddress): string {
  const host = address.host.includes(':') ? `[${address.host}]` : address.host;
  return `${host}:${address.port}`;
}

/** Parses and canonicalises in one step. */
export function normaliseAddress(text: string, defaultPort?: number): string {
  return formatAddress(parseAddress(text, defaultPort));
}

/**
 * The addresses to try for one gateway, in order: `primary` first, then each
 * alternate. Every entry is canonicalised; one that cannot be dialled is
 * dropped rather than failing the rest, and a repeat is kept once.
 *
 * A Mac may listen on several networks at once (its LAN, a mesh such as
 * NetBird, IPv6), and the phone may sit on only one of them, so a QR code or a
 * Bonjour record lists them all and the phone dials them in this order.
 */
export function candidateAddresses(
  primary: string | undefined,
  alternates: readonly string[] = [],
): string[] {
  const out: string[] = [];
  for (const entry of [primary, ...alternates]) {
    if (typeof entry !== 'string') continue;
    let canonical: string;
    try {
      canonical = normaliseAddress(entry);
    } catch {
      continue;
    }
    if (!out.includes(canonical)) out.push(canonical);
  }
  return out;
}

/**
 * Moves the address that answered to the front, keeping the others, in their
 * old order, as fallbacks. An address that is not one of the gateway's is
 * added in front: it answered, so it is the best one known.
 */
export function promoteAddress(
  addresses: { address: string; alternates?: readonly string[] },
  worked: string,
): { address: string; alternates: string[] } {
  const all = candidateAddresses(addresses.address, addresses.alternates);
  const [first] = candidateAddresses(worked);
  if (!first) return { address: all[0] ?? addresses.address, alternates: all.slice(1) };
  return { address: first, alternates: all.filter((entry) => entry !== first) };
}
