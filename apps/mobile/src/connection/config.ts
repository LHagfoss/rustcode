/**
 * Where this app connects, until a pairing screen exists.
 *
 * Pairing (the QR code and the manual code) is the next piece of work. Until
 * then a build can be pointed at a host with `EXPO_PUBLIC_*` variables, which
 * Expo inlines at build time:
 *
 *   EXPO_PUBLIC_RUSTCODE_ADDRESS=100.92.13.44:17879
 *   EXPO_PUBLIC_RUSTCODE_DEVICE_ID=0011223344556677
 *   EXPO_PUBLIC_RUSTCODE_TOKEN=<device token from the gateway's pairing>
 *   EXPO_PUBLIC_RUSTCODE_GATEWAY_ID=gw-…      (optional, checked against the host)
 *   EXPO_PUBLIC_RUSTCODE_HOST_NAME=studio    (optional, for display)
 *
 * `rustcode remote status` on the Mac lists the address and the paired devices.
 */
import type { HostCredentials } from './manager';

export type Env = Record<string, string | undefined>;

/**
 * Read once, as static member expressions, because Expo's build inlines
 * `process.env.EXPO_PUBLIC_*` and cannot inline a dynamic lookup.
 */
const ENVIRONMENT: Env = {
  EXPO_PUBLIC_RUSTCODE_ADDRESS: process.env.EXPO_PUBLIC_RUSTCODE_ADDRESS,
  EXPO_PUBLIC_RUSTCODE_DEVICE_ID: process.env.EXPO_PUBLIC_RUSTCODE_DEVICE_ID,
  EXPO_PUBLIC_RUSTCODE_TOKEN: process.env.EXPO_PUBLIC_RUSTCODE_TOKEN,
  EXPO_PUBLIC_RUSTCODE_GATEWAY_ID: process.env.EXPO_PUBLIC_RUSTCODE_GATEWAY_ID,
  EXPO_PUBLIC_RUSTCODE_HOST_NAME: process.env.EXPO_PUBLIC_RUSTCODE_HOST_NAME,
};

export function hostFromEnvironment(source: Env = ENVIRONMENT): HostCredentials | null {
  const address = source.EXPO_PUBLIC_RUSTCODE_ADDRESS?.trim();
  const deviceId = source.EXPO_PUBLIC_RUSTCODE_DEVICE_ID?.trim();
  const token = source.EXPO_PUBLIC_RUSTCODE_TOKEN?.trim();
  if (!address || !deviceId || !token) return null;
  return {
    address,
    deviceId,
    token,
    gatewayId: source.EXPO_PUBLIC_RUSTCODE_GATEWAY_ID?.trim() || undefined,
    hostName: source.EXPO_PUBLIC_RUSTCODE_HOST_NAME?.trim() || undefined,
  };
}
