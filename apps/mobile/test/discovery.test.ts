/**
 * Bonjour records of `_rustcode._tcp`, as the native browser resolves them,
 * turned into the list the pairing screen shows. The TXT keys are the Mac's
 * (`rustcode/engine/src/remote_gateway/discovery.rs`): `protocol`, `gateway`
 * and `caps`.
 */
import { describe, expect, it } from 'vitest';

import {
  SERVICE,
  classifyAddress,
  orderAddresses,
  parseDiscoveredMac,
  removeMac,
  upsertMac,
  type ResolvedService,
} from '@/discovery';

function record(overrides: Partial<ResolvedService> = {}): ResolvedService {
  return {
    name: 'Lagos Pro',
    fullName: 'Lagos Pro._rustcode._tcp.local.',
    host: 'rustcode-8e1f4b7a.local.',
    port: 17879,
    addresses: ['100.92.13.44', '192.168.1.20', 'fe80::1', 'fd7a:115c:a1e0::1'],
    txt: { protocol: '1', gateway: '8e1f4b7a', caps: 'connect_requests,desktops' },
    ...overrides,
  };
}

describe('the browsed service', () => {
  it('is the one the Mac announces', () => {
    expect(`_${SERVICE.type}._${SERVICE.protocol}.${SERVICE.domain}`).toBe('_rustcode._tcp.local.');
  });
});

describe('parsing a resolved record', () => {
  it('reads the name, gateway id, capabilities and dialable addresses, LAN first', () => {
    expect(parseDiscoveredMac(record())).toEqual({
      key: 'Lagos Pro',
      name: 'Lagos Pro',
      gatewayId: '8e1f4b7a',
      addresses: ['192.168.1.20:17879', '100.92.13.44:17879', '[fd7a:115c:a1e0::1]:17879'],
      caps: ['connect_requests', 'desktops'],
    });
  });

  it('takes the instance name from the full name when the short one is missing', () => {
    const mac = parseDiscoveredMac(
      record({ name: undefined, fullName: 'Studio\\.Lab._rustcode._tcp.local.' }),
    );
    expect(mac?.name).toBe('Studio.Lab');
  });

  it('skips another protocol version and accepts a record without one', () => {
    expect(parseDiscoveredMac(record({ txt: { protocol: '2', gateway: 'x' } }))).toBeUndefined();
    expect(parseDiscoveredMac(record({ txt: { gateway: 'x' } }))?.gatewayId).toBe('x');
  });

  it('tolerates a missing or odd TXT record', () => {
    const mac = parseDiscoveredMac(record({ txt: undefined }));
    expect(mac?.gatewayId).toBeUndefined();
    expect(mac?.caps).toEqual([]);
    expect(parseDiscoveredMac(record({ txt: ['protocol', '1'] }))?.gatewayId).toBeUndefined();
    expect(parseDiscoveredMac(record({ txt: { gateway: '' } }))?.gatewayId).toBeUndefined();
  });

  it('falls back to the advertised host when the record resolved no address', () => {
    // react-native-zeroconf can resolve a record before the responder's
    // addresses arrive; the name the gateway publishes still dials.
    const mac = parseDiscoveredMac(record({ addresses: undefined }));
    expect(mac?.addresses).toEqual(['rustcode-8e1f4b7a.local:17879']);
    expect(parseDiscoveredMac(record({ addresses: [] }))?.addresses).toEqual([
      'rustcode-8e1f4b7a.local:17879',
    ]);
  });

  it('falls back to the host when every resolved address is undialable', () => {
    const mac = parseDiscoveredMac(record({ addresses: ['127.0.0.1', 'fe80::1%en0'] }));
    expect(mac?.addresses).toEqual(['rustcode-8e1f4b7a.local:17879']);
  });

  it('takes a partial record: no TXT, no addresses, only the host and port', () => {
    const mac = parseDiscoveredMac({
      name: 'Lagos Pro',
      host: 'rustcode-8e1f4b7a.local.',
      port: '17879',
    });
    expect(mac).toEqual({
      key: 'Lagos Pro',
      name: 'Lagos Pro',
      gatewayId: undefined,
      addresses: ['rustcode-8e1f4b7a.local:17879'],
      caps: [],
    });
  });

  it('drops a record with no usable port, name or address', () => {
    expect(parseDiscoveredMac(record({ port: 0 }))).toBeUndefined();
    expect(parseDiscoveredMac(record({ port: 'x' }))).toBeUndefined();
    expect(parseDiscoveredMac(record({ addresses: undefined, host: undefined }))).toBeUndefined();
    expect(parseDiscoveredMac(record({ addresses: [], host: '' }))).toBeUndefined();
    expect(parseDiscoveredMac(record({ addresses: [], host: '127.0.0.1' }))).toBeUndefined();
    expect(parseDiscoveredMac(record({ addresses: [], host: '  ' }))).toBeUndefined();
    expect(parseDiscoveredMac(record({ name: '', fullName: undefined }))).toBeUndefined();
  });
});

describe('address order', () => {
  it('classifies LAN, mesh, other IPv4, IPv6 and what cannot be dialled', () => {
    expect(classifyAddress('192.168.1.20')).toBe('lan');
    expect(classifyAddress('10.0.0.4')).toBe('lan');
    expect(classifyAddress('172.20.1.1')).toBe('lan');
    expect(classifyAddress('100.92.13.44')).toBe('mesh');
    expect(classifyAddress('100.128.0.1')).toBe('ipv4');
    expect(classifyAddress('2001:db8::1')).toBe('ipv6');
    expect(classifyAddress('127.0.0.1')).toBe('unusable');
    expect(classifyAddress('169.254.3.3')).toBe('unusable');
    expect(classifyAddress('fe80::1')).toBe('unusable');
    expect(classifyAddress('::1')).toBe('unusable');
    expect(classifyAddress('rustcode.local')).toBe('unusable');
  });

  it('orders by class and keeps the browser’s order within one', () => {
    expect(orderAddresses(['2001:db8::1', '100.92.13.44', '10.0.0.9', '192.168.1.20'])).toEqual([
      '10.0.0.9',
      '192.168.1.20',
      '100.92.13.44',
      '2001:db8::1',
    ]);
  });
});

describe('the list of Macs', () => {
  const lagos = parseDiscoveredMac(record())!;
  const studio = parseDiscoveredMac(
    record({ name: 'Studio', addresses: ['192.168.1.30'], txt: { gateway: 'studio-gw' } }),
  )!;

  it('lists each Mac once, by name, replacing a record that arrives again', () => {
    let list = upsertMac([], lagos);
    list = upsertMac(list, studio);
    list = upsertMac(list, { ...lagos, addresses: ['192.168.1.21:17879'] });
    expect(list.map((mac) => mac.name)).toEqual(['Lagos Pro', 'Studio']);
    expect(list[0]?.addresses).toEqual(['192.168.1.21:17879']);
  });

  it('merges two instances of one gateway', () => {
    const second = { ...lagos, key: 'Lagos Pro (2)', addresses: ['[fd00::5]:17879'] };
    const list = upsertMac([lagos], second);
    expect(list).toHaveLength(1);
    expect(list[0]?.addresses).toEqual(['[fd00::5]:17879', ...lagos.addresses]);
  });

  it('drops a Mac the browser reports gone', () => {
    expect(removeMac([lagos, studio], 'Studio')).toEqual([lagos]);
  });
});
