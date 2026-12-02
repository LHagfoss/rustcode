/**
 * Opening a socket to a gateway that has more than one address.
 *
 * A Mac can listen on its LAN, on a mesh such as NetBird and on IPv6 at once,
 * and a phone usually reaches only some of them. The addresses are tried in
 * order, each with a short open timeout so a dead one costs seconds rather
 * than the OS's minute-long connect timeout; the last one gets the full time.
 *
 * Only *opening* the socket falls through to the next address. Once a socket
 * is open the gateway has been reached, and whatever it answers is final: a
 * pairing secret is never offered at a second address after the first one
 * may have consumed it.
 */
import { RemoteClientError, type RemoteClientErrorKind } from './client';

/** How long each address but the last may take to open its socket. */
export const FALLBACK_OPEN_TIMEOUT_MS = 3_500;

/** No address of the gateway opened a socket. */
export class UnreachableAddressesError extends RemoteClientError {
  /** Every address tried, in order. */
  readonly tried: string[];

  constructor(tried: string[], last: RemoteClientError) {
    super(last.kind, last.message, { code: last.code, retryAfterSecs: last.retryAfterSecs });
    this.name = 'UnreachableAddressesError';
    this.tried = tried;
  }
}

const UNREACHABLE_KINDS: ReadonlySet<RemoteClientErrorKind> = new Set([
  'socket_error',
  'connection_closed',
  'timeout',
]);

/** Whether an error from opening a socket means "try the next address". */
export function isUnreachable(error: unknown): error is RemoteClientError {
  return error instanceof RemoteClientError && UNREACHABLE_KINDS.has(error.kind);
}

/**
 * The open timeout for the `index`-th of `count` addresses: short while there
 * is another one to fall back to, the client's default for the last.
 */
export function openTimeoutFor(index: number, count: number): number | undefined {
  return index < count - 1 ? FALLBACK_OPEN_TIMEOUT_MS : undefined;
}

/**
 * Calls `open` for each address in turn until one resolves, and answers that
 * address with its value. An unreachable address moves on to the next; any
 * other error is thrown at once. When none opens, throws an
 * `UnreachableAddressesError` naming them all, carrying the last failure.
 */
export async function dialFirst<T>(
  addresses: readonly string[],
  open: (address: string, openTimeoutMs: number | undefined) => Promise<T>,
): Promise<{ address: string; value: T }> {
  if (addresses.length === 0) {
    throw new RemoteClientError('not_connected', 'the host has no address to dial');
  }
  let last: RemoteClientError | undefined;
  for (const [index, address] of addresses.entries()) {
    try {
      const value = await open(address, openTimeoutFor(index, addresses.length));
      return { address, value };
    } catch (error) {
      if (!isUnreachable(error)) throw error;
      last = error;
    }
  }
  throw new UnreachableAddressesError(
    [...addresses],
    last ?? new RemoteClientError('socket_error', 'no address could be reached'),
  );
}
