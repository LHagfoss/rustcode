/**
 * Pairing input and persistence: the QR payload, the manual address and code,
 * the install id, and what a completed pairing stores.
 *
 * The wire handshake itself is the connection manager's (`test/actions.test.ts`),
 * so the orchestration here is driven with a fake `pair()` and in-memory stores,
 * exactly as the app's secure store and AsyncStorage behave for the layers
 * above them.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { HostStore } from '@/hosts/hosts';
import { memoryHostsStorage, MemoryStorage } from '@/hosts/storage';
import { tokenKeyFor } from '@/hosts/hosts';
import {
  INSTALL_ID_KEY,
  PairingParseError,
  formatPairingCode,
  getOrCreateInstallId,
  isCompletePairingCode,
  pairingErrorMessage,
  parseAddress,
  parseManualPairing,
  parsePairingQr,
  pairingCodeDigits,
  pairHost,
  type PairingHandshake,
} from '@/pairing';
import { RemoteClientError } from '@/remote/client';
import type { PairedResult } from '@/remote/protocol';
import { goldenDir } from './support/decoded';

const goldenQr = readFileSync(join(goldenDir, 'pairing_qr.json'), 'utf8');

describe('pairing QR payload', () => {
  it('reads the golden payload into a credential pairing', () => {
    expect(parsePairingQr(goldenQr)).toEqual({
      source: 'qr',
      method: 'credential',
      address: '100.92.13.44:17879',
      secret: 'q0lYc1o3bXJ3T2d5d0l2Rk5kU2tqeTZqZ0Z2ZUo0V2s',
      gatewayId: 'gw-8e1f4b7a',
      hostName: 'studio',
      alternates: ['192.168.1.20:17879'],
      sealedKey: 'MeAwP9ZBjS-MDni5HyLoyu0Pvkhlbc9HZ-SDT3Abj2I',
    });
  });

  it('keeps a payload without sealed_key plain, as an older Mac writes it', () => {
    const payload = JSON.parse(goldenQr) as Record<string, unknown>;
    delete payload.sealed_key;
    const input = parsePairingQr(JSON.stringify(payload));
    expect(input).not.toHaveProperty('sealedKey');
    expect(input.secret).toBe('q0lYc1o3bXJ3T2d5d0l2Rk5kU2tqeTZqZ0Z2ZUo0V2s');
  });

  it('drops a sealed_key that is not a 32-byte base64url key', () => {
    for (const bad of ['', 'not base64!', 'MeAwP9ZBjS-MDni5HyLoyu0Pvkhlbc9HZ-SDT3Abj2', 'AAAA', 42]) {
      const payload = { ...(JSON.parse(goldenQr) as Record<string, unknown>), sealed_key: bad };
      expect(parsePairingQr(JSON.stringify(payload))).not.toHaveProperty('sealedKey');
    }
  });

  it('accepts a payload without the optional host name', () => {
    const payload = JSON.parse(goldenQr) as Record<string, unknown>;
    delete payload.host_name;
    const input = parsePairingQr(JSON.stringify(payload));
    expect(input.hostName).toBeUndefined();
    expect(input.address).toBe('100.92.13.44:17879');
  });

  it('refuses another protocol version instead of guessing', () => {
    const payload = { ...JSON.parse(goldenQr), protocol_version: 2 };
    expect(() => parsePairingQr(JSON.stringify(payload))).toThrowError(PairingParseError);
    try {
      parsePairingQr(JSON.stringify(payload));
    } catch (error) {
      expect(error).toMatchObject({ reason: 'wrong_version' });
      expect((error as Error).message).toContain('2');
    }
  });

  it('refuses garbage, an empty code and something that is not a pairing payload', () => {
    const reasonOf = (text: string) => {
      try {
        parsePairingQr(text);
      } catch (error) {
        return (error as PairingParseError).reason;
      }
      return 'parsed';
    };
    expect(reasonOf('')).toBe('empty');
    expect(reasonOf('hello there')).toBe('not_json');
    expect(reasonOf('[]')).toBe('invalid_payload');
    expect(reasonOf('42')).toBe('invalid_payload');
    expect(reasonOf(JSON.stringify({ protocol_version: 1, address: '1.2.3.4:17879' }))).toBe(
      'invalid_payload',
    );
  });

  it('refuses a payload whose address cannot be dialled', () => {
    const payload = { ...JSON.parse(goldenQr), address: 'not an address' };
    try {
      parsePairingQr(JSON.stringify(payload));
    } catch (error) {
      expect(error).toBeInstanceOf(PairingParseError);
      expect(error).toMatchObject({ reason: 'invalid_address' });
    }
  });
});

describe('manual pairing entry', () => {
  it('accepts the eight digits with or without the separator', () => {
    expect(parseManualPairing({ address: '100.92.13.44:17879', code: '4821-9034' })).toEqual({
      source: 'manual',
      method: 'code',
      address: '100.92.13.44:17879',
      secret: '4821-9034',
    });
    expect(
      parseManualPairing({ address: '100.92.13.44:17879', code: '48219034' }).secret,
    ).toBe('4821-9034');
    expect(
      parseManualPairing({ address: '100.92.13.44:17879', code: '4821 9034' }).secret,
    ).toBe('4821-9034');
  });

  it('adds the gateway port to a bare host, and drops a scheme and a path', () => {
    expect(parseManualPairing({ address: 'studio', code: '48219034' }).address).toBe(
      'studio:17879',
    );
    expect(
      parseManualPairing({ address: 'ws://100.92.13.44:17879/', code: '48219034' }).address,
    ).toBe('100.92.13.44:17879');
    expect(
      parseManualPairing({ address: '[fe80::1]:17879', code: '48219034' }).address,
    ).toBe('[fe80::1]:17879');
  });

  it('refuses a short code, letters, and an unusable address', () => {
    const reasonOf = (address: string, code: string) => {
      try {
        parseManualPairing({ address, code });
      } catch (error) {
        return (error as PairingParseError).reason;
      }
      return 'parsed';
    };
    expect(reasonOf('studio', '4821')).toBe('invalid_code');
    expect(reasonOf('studio', 'abcd')).toBe('invalid_code');
    expect(reasonOf('', '48219034')).toBe('invalid_address');
    expect(reasonOf('studio:70000', '48219034')).toBe('invalid_address');
    expect(reasonOf('fe80::1', '48219034')).toBe('invalid_address');
  });

  it('formats a typed code while it is being entered', () => {
    expect(formatPairingCode('')).toBe('');
    expect(formatPairingCode('482')).toBe('482');
    expect(formatPairingCode('4821')).toBe('4821');
    expect(formatPairingCode('48219')).toBe('4821-9');
    expect(formatPairingCode('48219034')).toBe('4821-9034');
    expect(formatPairingCode('4821-9034')).toBe('4821-9034');
    expect(formatPairingCode('48-21-90-34')).toBe('4821-9034');
    expect(formatPairingCode('abc1234')).toBe('1234');
    expect(pairingCodeDigits('4821-9034')).toBe('48219034');
    expect(isCompletePairingCode('4821-9034')).toBe(true);
    expect(isCompletePairingCode('4821-903')).toBe(false);
  });

  it('keeps a typed error message for the form', () => {
    expect(pairingErrorMessage(new Error('nope'))).toBe('nope');
    expect(pairingErrorMessage('something odd')).toBe('Pairing failed');
  });

  it('explains a refused pairing without saying which of the three it was', () => {
    const refused = pairingErrorMessage(
      new RemoteClientError('handshake_rejected', '', { code: 'pairing_failed' }),
    );
    expect(refused).toContain('wrong, expired, or already used');
    expect(refused).toContain('new one');

    expect(
      pairingErrorMessage(
        new RemoteClientError('handshake_rejected', '', {
          code: 'rate_limited',
          retryAfterSecs: 240,
        }),
      ),
    ).toContain('4 minutes');

    expect(pairingErrorMessage(new RemoteClientError('timeout', ''))).toContain(
      'did not answer',
    );
    expect(pairingErrorMessage(new RemoteClientError('socket_error', ''))).toContain(
      'Could not reach the Mac',
    );
  });
});

describe('install id', () => {
  it('generates one on first use and keeps it', async () => {
    const storage = new MemoryStorage();
    let generated = 0;
    const generate = () => {
      generated += 1;
      return `install-${generated}`.padEnd(20, '0');
    };

    const first = await getOrCreateInstallId(storage, generate);
    const second = await getOrCreateInstallId(storage, generate);
    expect(second).toBe(first);
    expect(generated).toBe(1);
    expect(await storage.getItem(INSTALL_ID_KEY)).toBe(first);
  });

  it('replaces a stored value the host would ignore', async () => {
    const storage = new MemoryStorage({ [INSTALL_ID_KEY]: 'short' });
    const id = await getOrCreateInstallId(storage, () => 'a'.repeat(20));
    expect(id).toBe('a'.repeat(20));
    expect(await storage.getItem(INSTALL_ID_KEY)).toBe('a'.repeat(20));
  });

  it('generates a value inside the contract bounds', async () => {
    const id = await getOrCreateInstallId(new MemoryStorage());
    expect(id.length).toBeGreaterThanOrEqual(16);
    expect(id.length).toBeLessThanOrEqual(128);
  });
});

/** A `pair()` that answers `paired`, recording what it was asked. */
function fakeHandshake(answer: Partial<PairedResult> = {}) {
  const calls: Parameters<PairingHandshake['pair']>[0][] = [];
  const handshake: PairingHandshake = {
    async pair(input) {
      calls.push(input);
      return {
        type: 'paired',
        gatewayId: 'gw-test',
        instanceId: 'inst-test',
        deviceId: 'device-test',
        deviceName: 'Test iPhone',
        token: 'token-test',
        hostName: 'studio',
        expiresAt: '2026-08-22T09:15:00Z',
        ...answer,
      };
    },
  };
  return { handshake, calls };
}

describe('pairing a host', () => {
  it('stores the token in the secure store and only a summary beside it', async () => {
    const storage = memoryHostsStorage();
    const hosts = new HostStore(storage);
    const { handshake, calls } = fakeHandshake();

    const host = await pairHost(
      parseManualPairing({ address: '100.92.13.44:17879', code: '4821-9034' }),
      {
        handshake,
        hosts,
        installStorage: storage.secrets,
        deviceName: 'Test iPhone',
        now: () => 1_000,
      },
    );

    expect(host).toMatchObject({
      gatewayId: 'gw-test',
      address: '100.92.13.44:17879',
      deviceId: 'device-test',
      token: 'token-test',
      name: 'studio',
      pairedAt: 1_000,
      lastUsedAt: 1_000,
    });
    expect(calls[0]).toMatchObject({
      method: 'code',
      secret: '4821-9034',
      address: '100.92.13.44:17879',
      deviceName: 'Test iPhone',
    });
    expect(calls[0]?.installId).toBeDefined();

    // The secret is under its own key, and the index never carries it.
    expect(await storage.secrets.getItem(tokenKeyFor('gw-test'))).toBe('token-test');
    const index = storage.metadata.snapshot()['rustcode.hosts.v1'] ?? '';
    expect(index).not.toContain('token-test');
    expect(index).toContain('gw-test');

    await hosts.load();
    expect(hosts.state.hosts).toEqual([
      expect.objectContaining({ gatewayId: 'gw-test', name: 'studio' }),
    ]);
    expect(await hosts.lastUsed()).toMatchObject({ token: 'token-test' });
  });

  it('seals the pairing to the QR code key and keeps it for later connections', async () => {
    const storage = memoryHostsStorage();
    const hosts = new HostStore(storage);
    const { handshake, calls } = fakeHandshake({ gatewayId: 'gw-8e1f4b7a' });

    await pairHost(parsePairingQr(goldenQr), {
      handshake,
      hosts,
      installStorage: storage.secrets,
      deviceName: 'Test iPhone',
      now: () => 1_000,
    });

    const key = 'MeAwP9ZBjS-MDni5HyLoyu0Pvkhlbc9HZ-SDT3Abj2I';
    expect(calls[0]?.sealedKey).toBe(key);
    // A fresh store reads the key back from the index, beside the address.
    const reread = new HostStore(storage);
    await reread.load();
    expect(reread.state.hosts[0]?.sealedKey).toBe(key);
    expect(await reread.get('gw-8e1f4b7a')).toMatchObject({ sealedKey: key, token: 'token-test' });
  });

  it('pairs a host without a key in the clear, and stores none', async () => {
    const storage = memoryHostsStorage();
    const hosts = new HostStore(storage);
    const { handshake, calls } = fakeHandshake();
    const host = await pairHost(
      parseManualPairing({ address: '100.92.13.44:17879', code: '4821-9034' }),
      { handshake, hosts, installStorage: storage.secrets, deviceName: 'Test iPhone' },
    );
    expect(calls[0]).not.toHaveProperty('sealedKey');
    expect(host).not.toHaveProperty('sealedKey');
  });

  it('pairs the same host again without leaving a second record', async () => {
    const storage = memoryHostsStorage();
    const hosts = new HostStore(storage);
    const input = parseManualPairing({ address: '100.92.13.44:17879', code: '4821-9034' });

    const first = fakeHandshake();
    await pairHost(input, {
      handshake: first.handshake,
      hosts,
      installStorage: storage.secrets,
      deviceName: 'Test iPhone',
      now: () => 1_000,
    });

    const second = fakeHandshake({ deviceId: 'device-2', token: 'token-2' });
    await pairHost(input, {
      handshake: second.handshake,
      hosts,
      installStorage: storage.secrets,
      deviceName: 'Test iPhone',
      now: () => 2_000,
    });

    await hosts.load();
    expect(hosts.state.hosts).toHaveLength(1);
    expect(await storage.secrets.getItem(tokenKeyFor('gw-test'))).toBe('token-2');
    expect(await hosts.get('gw-test')).toMatchObject({ deviceId: 'device-2' });
    // The install id is reused, so the host replaces its old device record.
    expect(second.calls[0]?.installId).toBe(first.calls[0]?.installId);
  });

  it('refuses a `paired` answer without a device token', async () => {
    const storage = memoryHostsStorage();
    const hosts = new HostStore(storage);
    const { handshake } = fakeHandshake({ token: '' });

    await expect(
      pairHost(parseManualPairing({ address: 'studio', code: '4821-9034' }), {
        handshake,
        hosts,
        installStorage: storage.secrets,
        deviceName: 'Test iPhone',
      }),
    ).rejects.toThrow(/without a device token/);
    expect(await storage.metadata.getItem('rustcode.hosts.v1')).toBeNull();
  });
});

describe('address parsing', () => {
  it('accepts host:port, a scheme, a path and a bare host', () => {
    expect(parseAddress('100.92.13.44:17879')).toEqual({ host: '100.92.13.44', port: 17879 });
    expect(parseAddress('ws://studio:17879/')).toEqual({ host: 'studio', port: 17879 });
    expect(parseAddress('studio')).toEqual({ host: 'studio', port: 17879 });
    expect(parseAddress('[::1]:1234')).toEqual({ host: '::1', port: 1234 });
  });

  it('refuses what a socket cannot dial', () => {
    const reasonOf = (text: string) => {
      try {
        parseAddress(text);
      } catch (error) {
        return (error as { reason?: string }).reason;
      }
      return 'parsed';
    };
    expect(reasonOf('')).toBe('empty');
    expect(reasonOf('host:abc')).toBe('invalid_port');
    expect(reasonOf('host:0')).toBe('invalid_port');
    expect(reasonOf('host:99999')).toBe('invalid_port');
    expect(reasonOf('fe80::1')).toBe('invalid_host');
  });
});
