/**
 * Macs found on the network, from their Bonjour records.
 *
 * The Mac's gateway announces `_rustcode._tcp` in `local.`: the instance name
 * is the machine's name as its user knows it, and the TXT record carries
 * `protocol` (the remote protocol major version), `gateway` (the gateway id a
 * pairing is filed under) and `caps` (comma-separated optional handshakes).
 * See `rustcode/engine/src/remote_gateway/discovery.rs` in the RustCode
 * repository.
 *
 * Pure TypeScript: the native browser (`browser.ts`) hands each resolved
 * service to `parseDiscoveredMac`, so this layer is tested without a device.
 */
import { formatAddress } from '@/pairing/address';
import { PROTOCOL_VERSION } from '@/remote/protocol';

/** The service type the gateway announces, in the parts a browser asks for. */
export const SERVICE = { type: 'rustcode', protocol: 'tcp', domain: 'local.' } as const;

/** What a Bonjour browser resolves; the subset of its record this app reads. */
export interface ResolvedService {
  name?: unknown;
  fullName?: unknown;
  host?: unknown;
  port?: unknown;
  addresses?: unknown;
  txt?: unknown;
}

/** One Mac on the network. */
export interface DiscoveredMac {
  /** The service instance name: the key a later `remove` names. */
  key: string;
  /** The machine's name, as the Mac announces it. */
  name: string;
  /** The gateway id; a saved host with the same id is this Mac. */
  gatewayId?: string;
  /** Canonical `host:port` addresses, the likeliest to answer first. */
  addresses: string[];
  caps: string[];
}

const FALLBACK_NAME = 'RustCode';

/**
 * A resolved service as a Mac, or `undefined` when it cannot be dialled or
 * speaks another protocol version. An unknown TXT key is ignored; a missing
 * `protocol` is taken as this one, as the field may be absent from an older
 * announcement.
 *
 * The addresses come from the record's resolved address list when there is
 * one. A record without them (a partial resolve, a responder that answers only
 * the service's own target) still names the host the gateway advertises, which
 * the phone can resolve itself, so it is kept as the last address to try.
 */
export function parseDiscoveredMac(service: ResolvedService): DiscoveredMac | undefined {
  const port = typeof service.port === 'number' ? service.port : Number(service.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;

  const txt = txtRecord(service.txt);
  const protocol = txt.protocol;
  if (protocol !== undefined && protocol !== String(PROTOCOL_VERSION)) return undefined;

  const ips = Array.isArray(service.addresses)
    ? service.addresses.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const hosts = orderAddresses(ips);
  // The advertised host is a fallback, not an extra candidate: when the
  // record resolved to dialable addresses they are the better answer, and a
  // record that resolved to none is still reachable by the name the gateway
  // published for itself.
  if (hosts.length === 0) {
    const target = serviceHost(service.host);
    if (target !== undefined) hosts.push(target);
  }
  const addresses = hosts
    .map((host) => formatAddress({ host, port }))
    .filter((address, index, all) => all.indexOf(address) === index);
  if (addresses.length === 0) return undefined;

  const key = text(service.name) ?? text(service.fullName);
  if (!key) return undefined;

  return {
    key,
    name: instanceName(key) || FALLBACK_NAME,
    gatewayId: txt.gateway || undefined,
    addresses,
    caps: txt.caps
      ? txt.caps
          .split(',')
          .map((cap) => cap.trim())
          .filter(Boolean)
      : [],
  };
}

/** The TXT record as strings; anything that is not a string-keyed value is dropped. */
function txtRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') out[key.toLowerCase()] = entry;
    else if (typeof entry === 'number' || typeof entry === 'boolean') {
      out[key.toLowerCase()] = String(entry);
    }
  }
  return out;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * The host a resolved service points at, as a name this phone can dial: the
 * trailing root dot is dropped, because the socket layer treats a fully
 * qualified name it did not ask for as a different name.
 */
function serviceHost(value: unknown): string | undefined {
  const host = text(value)?.replace(/\.$/, '');
  if (!host || /\s/.test(host)) return undefined;
  // A tunnel resolver may answer with the wildcard or loopback: neither is the
  // Mac as seen from this phone.
  if (host === '0.0.0.0' || host === '::' || host === '127.0.0.1' || host === '::1') {
    return undefined;
  }
  return host;
}

/** `Studio._rustcode._tcp.local.` → `Studio`, with DNS-SD escapes undone. */
function instanceName(name: string): string {
  const suffix = /\._rustcode\._tcp\.(local\.?)?$/i;
  return name
    .replace(suffix, '')
    .replace(/\\(\d{3})/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/\\(.)/g, '$1')
    .trim();
}

/** The address family and network an IP is on, for ordering. */
export type AddressClass = 'lan' | 'mesh' | 'ipv4' | 'ipv6' | 'unusable';

/**
 * How likely a phone on the same network is to reach an address: a private
 * LAN address first, then the CGNAT range a mesh such as NetBird or Tailscale
 * uses, then any other IPv4, then IPv6. Loopback, link-local, unspecified and
 * multicast addresses cannot be dialled from another device.
 */
export function classifyAddress(ip: string): AddressClass {
  const host = ip.trim();
  const v4 = parseIpv4(host);
  if (v4) {
    const [a, b] = v4;
    if (a === 0 || a === 127 || a >= 224) return 'unusable';
    if (a === 169 && b === 254) return 'unusable';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'lan';
    if (a === 100 && b >= 64 && b <= 127) return 'mesh';
    return 'ipv4';
  }
  if (!host.includes(':')) return 'unusable';
  const lower = host.toLowerCase();
  // A scoped address (`fe80::1%en0`) names an interface on the Mac, not here.
  if (lower.includes('%')) return 'unusable';
  if (lower === '::' || lower === '::1') return 'unusable';
  if (/^fe[89ab]/.test(lower) || lower.startsWith('ff')) return 'unusable';
  return 'ipv6';
}

const CLASS_ORDER: Record<Exclude<AddressClass, 'unusable'>, number> = {
  lan: 0,
  mesh: 1,
  ipv4: 2,
  ipv6: 3,
};

/** The dialable addresses, best first, stable within a class. */
export function orderAddresses(ips: readonly string[]): string[] {
  return ips
    .map((ip, index) => ({ ip: ip.trim(), index, kind: classifyAddress(ip) }))
    .filter(
      (entry): entry is { ip: string; index: number; kind: Exclude<AddressClass, 'unusable'> } =>
        entry.kind !== 'unusable',
    )
    .sort((left, right) => CLASS_ORDER[left.kind] - CLASS_ORDER[right.kind] || left.index - right.index)
    .map((entry) => entry.ip);
}

function parseIpv4(host: string): [number, number, number, number] | undefined {
  const parts = host.split('.');
  if (parts.length !== 4) return undefined;
  const numbers = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (numbers.some((value) => !Number.isInteger(value) || value > 255)) return undefined;
  return numbers as [number, number, number, number];
}

/**
 * The list a screen shows: one entry per Mac, sorted by name. A Mac whose
 * record arrives again (a re-announcement, a new address) replaces its entry;
 * two records naming one gateway (two interfaces) are merged.
 */
export function upsertMac(list: readonly DiscoveredMac[], mac: DiscoveredMac): DiscoveredMac[] {
  const same = (entry: DiscoveredMac) =>
    entry.key === mac.key || (mac.gatewayId !== undefined && entry.gatewayId === mac.gatewayId);
  // A fresh record of the same instance replaces its old addresses; another
  // instance of the same gateway adds its own.
  const previous = list.filter((entry) => same(entry) && entry.key !== mac.key);
  const merged: DiscoveredMac = previous.reduce<DiscoveredMac>(
    (acc, entry) => ({
      ...acc,
      addresses: [...acc.addresses, ...entry.addresses].filter(
        (address, index, all) => all.indexOf(address) === index,
      ),
    }),
    mac,
  );
  return sortMacs([...list.filter((entry) => !same(entry)), merged]);
}

/** Drops the Mac a browser reported gone, by its instance name. */
export function removeMac(list: readonly DiscoveredMac[], key: string): DiscoveredMac[] {
  return list.filter((entry) => entry.key !== key);
}

function sortMacs(list: DiscoveredMac[]): DiscoveredMac[] {
  return list.sort((left, right) => left.name.localeCompare(right.name));
}
