/**
 * Reaching a gateway through a RustCode relay, from any network.
 *
 * A host registered with a relay reports it as a route of kind `relay`,
 * `rustcode-relay://host:port` (and a pairing QR code may name one as
 * `relay`). To dial it the phone:
 *
 * 1. asks `GET http://host:port/v1/challenge` for `{challenge, relay_id}`;
 * 2. signs `relaySignedMessage(relay_id, challenge, gateway_id)` with its
 *    device key;
 * 3. opens `ws://host:port/v1/dial?machine=…&key=…&challenge=…&signature=…`.
 *
 * From there the socket is the gateway's own, exactly as on the LAN: the
 * sealed handshake runs first, then `describe` and a signed `authenticate`.
 * The relay copies bytes it cannot read, which is why a relay route is only
 * dialled for a host with a `sealed_key`: no token or frame crosses it in the
 * clear.
 *
 * A refusal before the upgrade is an HTTP status with `{code, message}`. The
 * challenge request can read it; a React Native WebSocket cannot, so a socket
 * that never opens gets a message naming the likely causes.
 */
import { RemoteClientError } from './client';
import { type DeviceKey, relaySignedMessage } from './device-key';
import { relayTarget } from './relay-address';

export {
  DEFAULT_RELAY_PORT,
  RELAY_SCHEME,
  isRelayAddress,
  normaliseRelayAddress,
  relayAddresses,
  relayTarget,
} from './relay-address';

/** How long the challenge request may take before the relay counts as unreachable. */
export const RELAY_CHALLENGE_TIMEOUT_MS = 8_000;

/** The one `fetch` feature the relay dial needs, so the tests can fake it. */
export type RelayFetch = (
  url: string,
  init: { method: 'GET'; signal?: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

/** Where the relay hands out a dial challenge. */
export function relayChallengeUrl(target: string): string {
  return `http://${target}/v1/challenge`;
}

/** The WebSocket a device opens to be spliced to `machine`. */
export function relayDialUrl(input: {
  target: string;
  machine: string;
  publicKey: string;
  challenge: string;
  signature: string;
}): string {
  const query = [
    ['machine', input.machine],
    ['key', input.publicKey],
    ['challenge', input.challenge],
    ['signature', input.signature],
  ]
    .map(([name, value]) => `${name}=${encodeURIComponent(value ?? '')}`)
    .join('&');
  return `ws://${input.target}/v1/dial?${query}`;
}

/** The message to show for a relay's refusal, by its HTTP status and `code`. */
export function relayRefusalMessage(status: number, code?: string): string {
  if (code === 'not_allowed' || status === 403) {
    return 'The relay does not let this phone through yet. Connect once on the same network as the computer, then try again.';
  }
  if (code === 'machine_offline' || code === 'offline' || status === 404) {
    return 'The computer is not connected to its relay right now.';
  }
  if (code === 'busy' || status === 503) return 'The relay is busy. Try again in a moment.';
  if (code === 'timeout' || status === 504) {
    return 'The computer did not answer through the relay in time.';
  }
  if (code === 'unauthorized' || status === 401) {
    return 'The relay did not accept this phone’s signature.';
  }
  return `The relay refused the connection (HTTP ${status}).`;
}

/** A relay that refused or could not be reached; always "try another route". */
function relayError(message: string, code: string): RemoteClientError {
  return new RemoteClientError('socket_error', message, { code });
}

/** The code a relay refusal is reported under: `relay_` and the relay's code. */
function relayCode(status: number, code?: string): string {
  if (code) return `relay_${code}`;
  switch (status) {
    case 401:
      return 'relay_unauthorized';
    case 403:
      return 'relay_not_allowed';
    case 404:
      return 'relay_offline';
    case 503:
      return 'relay_busy';
    case 504:
      return 'relay_timeout';
    default:
      return 'relay_refused';
  }
}

/**
 * Asks the relay at `address` for a challenge, signs it for `machine` with
 * `key`, and answers the WebSocket URL to open. Rejects with a
 * `RemoteClientError` of kind `socket_error`, so the caller treats a relay
 * that refused like an address that did not open.
 */
export async function prepareRelayDial(input: {
  address: string;
  machine: string;
  key: DeviceKey;
  fetch: RelayFetch;
  timeoutMs?: number;
}): Promise<string> {
  const target = relayTarget(input.address);
  if (!target) throw relayError('that relay route is not an address', 'relay_invalid');
  if (!input.machine) throw relayError('the computer has no id to dial', 'relay_invalid');

  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(relayError('The relay did not answer in time.', 'relay_unreachable'));
    }, input.timeoutMs ?? RELAY_CHALLENGE_TIMEOUT_MS);
  });

  let status: number;
  let body: unknown;
  try {
    const response = await Promise.race([
      input.fetch(relayChallengeUrl(target), { method: 'GET', signal: controller?.signal }),
      timeout,
    ]);
    status = response.status;
    body = await Promise.race([response.json().catch(() => undefined), timeout]);
  } catch (error) {
    if (error instanceof RemoteClientError) throw error;
    throw relayError('The relay could not be reached.', 'relay_unreachable');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const fields =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  if (status < 200 || status >= 300) {
    const code = typeof fields.code === 'string' ? fields.code : undefined;
    throw relayError(relayRefusalMessage(status, code), relayCode(status, code));
  }
  const challenge = typeof fields.challenge === 'string' ? fields.challenge : '';
  const relayId = typeof fields.relay_id === 'string' ? fields.relay_id : '';
  if (!challenge || !relayId) {
    throw relayError('The relay answered without a challenge.', 'relay_invalid');
  }
  const signature = input.key.sign(relaySignedMessage(relayId, challenge, input.machine));
  return relayDialUrl({
    target,
    machine: input.machine,
    publicKey: input.key.publicKey,
    challenge,
    signature,
  });
}

/**
 * What a relay socket that never opened most likely means: React Native does
 * not say which HTTP status refused the upgrade.
 */
export const RELAY_SOCKET_FAILED =
  'The relay did not connect this phone to the computer. The computer may be offline, or the relay may not let this phone through until it connects once on the same network.';
