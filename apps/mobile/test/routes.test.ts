/**
 * A host's routes: how they are ordered, merged with what the host reports,
 * promoted when one answers, and re-probed while connected so the app moves
 * back to a better network as soon as it works.
 */
import { describe, expect, it, vi } from 'vitest';

import { ConnectionManager } from '@/connection/manager';
import { createConnectionStore } from '@/connection/store';
import { HostStore } from '@/hosts/hosts';
import {
  addressesOf,
  classifyAddress,
  mergeRoutes,
  promoteRoute,
  routesFrom,
} from '@/hosts/routes';
import { memoryHostsStorage } from '@/hosts/storage';
import { decodeHandshakeResponse } from '@/remote/wire';
import { authenticatedFrame, FakeTransportFactory, flush, responseFrame, threadsResult } from './support/fake-transport';

const lan = '192.168.1.20:17879';
const vpn = '100.92.13.44:17879';
const name = 'rustcode-8e1f4b7a.local:17879';

describe('routes in the handshake', () => {
  it('reads the host’s current routes and tolerates a kind it does not know', () => {
    const response = decodeHandshakeResponse({
      type: 'authenticated',
      protocol_version: 1,
      gateway_id: 'gw-test',
      instance_id: 'inst-test',
      device_id: 'device-test',
      routes: [
        { address: lan, kind: 'lan' },
        { address: vpn, kind: 'vpn' },
        { address: 'mesh.example:17879', kind: 'something-new' },
        { kind: 'lan' },
      ],
    });
    expect(response.type).toBe('authenticated');
    if (response.type !== 'authenticated') return;
    expect(response.routes).toEqual([
      { address: lan, kind: 'lan' },
      { address: vpn, kind: 'vpn' },
      { address: 'mesh.example:17879', kind: 'unknown' },
    ]);
  });

  it('reads a handshake from an older host without routes', () => {
    const response = decodeHandshakeResponse(authenticatedFrame());
    expect(response.type).toBe('authenticated');
    if (response.type !== 'authenticated') return;
    expect(response.routes).toBeUndefined();
  });
});

describe('route kinds', () => {
  it('names a private LAN, a mesh VPN, a host name and a public address', () => {
    expect(classifyAddress(lan)).toBe('lan');
    expect(classifyAddress('10.0.0.5:17879')).toBe('lan');
    expect(classifyAddress(vpn)).toBe('vpn');
    expect(classifyAddress('100.127.255.1:17879')).toBe('vpn');
    expect(classifyAddress(name)).toBe('hostname');
    expect(classifyAddress('mac.netbird.cloud:17879')).toBe('public');
    expect(classifyAddress('203.0.113.9:17879')).toBe('public');
  });

  it('builds routes in the order the QR code gave them', () => {
    expect(routesFrom(vpn, [lan, name])).toEqual([
      { address: vpn, kind: 'vpn' },
      { address: lan, kind: 'lan' },
      { address: name, kind: 'hostname' },
    ]);
    expect(addressesOf(routesFrom(vpn, [lan]))).toEqual([vpn, lan]);
  });
});

describe('merging and promoting routes', () => {
  it('keeps the order it is given and every address once', () => {
    expect(
      mergeRoutes(
        [
          { address: lan, kind: 'lan' },
          { address: vpn, kind: 'vpn' },
        ],
        [
          { address: vpn, kind: 'vpn' },
          { address: name, kind: 'hostname' },
          { address: lan, kind: 'lan' },
        ],
      ),
    ).toEqual([
      { address: lan, kind: 'lan' },
      { address: vpn, kind: 'vpn' },
      { address: name, kind: 'hostname' },
    ]);
  });

  it('upgrades a kind the host now names and drops what cannot be dialled', () => {
    expect(
      mergeRoutes(
        [{ address: vpn, kind: 'unknown' }],
        [
          { address: vpn, kind: 'vpn' },
          { address: 'nope:port', kind: 'lan' },
        ],
      ),
    ).toEqual([{ address: vpn, kind: 'vpn' }]);
  });

  it('moves the route that answered to the front', () => {
    expect(
      promoteRoute(
        [
          { address: lan, kind: 'lan' },
          { address: vpn, kind: 'vpn' },
          { address: name, kind: 'hostname' },
        ],
        vpn,
      ),
    ).toEqual([
      { address: vpn, kind: 'vpn' },
      { address: lan, kind: 'lan' },
      { address: name, kind: 'hostname' },
    ]);
  });
});

describe('saved host routes', () => {
  it('takes the host’s reported order and keeps the address in use first', async () => {
    const hosts = new HostStore(memoryHostsStorage(), { now: () => 5 });
    await hosts.save({
      gatewayId: 'gw-test',
      address: vpn,
      alternates: [lan],
      deviceId: 'device',
      token: 'token',
      name: 'Lagos Pro',
      pairedAt: 1,
    });
    await hosts.addRoutes('gw-test', [
      { address: lan, kind: 'lan' },
      { address: vpn, kind: 'vpn' },
      { address: name, kind: 'hostname' },
    ]);
    const host = await hosts.get('gw-test');
    expect(host?.routes).toEqual([
      { address: lan, kind: 'lan' },
      { address: vpn, kind: 'vpn' },
      { address: name, kind: 'hostname' },
    ]);
    expect(host?.address).toBe(lan);

    // The one that answered is dialled first on the next launch.
    await hosts.markUsed('gw-test', vpn);
    const promoted = await hosts.get('gw-test');
    expect(promoted?.address).toBe(vpn);
    expect(promoted?.routes?.[0]).toEqual({ address: vpn, kind: 'vpn' });
    expect(promoted?.alternates).toEqual([lan, name]);
  });

  it('migrates a record written before routes existed', async () => {
    const storage = memoryHostsStorage();
    await storage.metadata.setItem(
      'rustcode.hosts.v1',
      JSON.stringify({
        version: 1,
        lastGatewayId: 'gw-test',
        hosts: [
          {
            gatewayId: 'gw-test',
            address: vpn,
            alternates: [lan],
            deviceId: 'device',
            name: 'Lagos Pro',
            pairedAt: 1,
          },
        ],
      }),
    );
    const hosts = new HostStore(storage, { now: () => 5 });
    await hosts.load();
    expect(hosts.state.hosts[0]?.routes).toEqual([
      { address: vpn, kind: 'vpn' },
      { address: lan, kind: 'lan' },
    ]);
    expect(hosts.state.hosts[0]?.address).toBe(vpn);
  });
});

describe('moving back to an earlier route', () => {
  it('probes the routes before the one in use and reconnects over the first that answers', async () => {
    vi.useFakeTimers();
    try {
      const factory = new FakeTransportFactory();
      const target = new ConnectionManager({
        store: createConnectionStore(),
        transport: factory,
        requestTimeoutMs: 5_000,
        reconnect: { baseDelayMs: 100, maxDelayMs: 2_000 },
        random: () => 0,
      });
      target.start({
        address: vpn,
        routes: [
          { address: lan, kind: 'lan' },
          { address: vpn, kind: 'vpn' },
        ],
        alternates: [lan],
        deviceId: 'device-test',
        token: 'token',
        gatewayId: 'gw-test',
      });
      await flush();
      // The first route (the LAN) does not open; the VPN one does.
      factory.last.drop('the LAN is not reachable here');
      await flush();
      expect(factory.last.url).toBe(`ws://${vpn}/`);
      factory.last.open();
      await flush();
      factory.last.receive(
        authenticatedFrame({
          routes: [
            { address: lan, kind: 'lan' },
            { address: vpn, kind: 'vpn' },
          ],
        }),
      );
      await flush();
      const subscribe = factory.last.requestIdsOf('subscribe_threads')[0];
      if (subscribe) {
        factory.last.receive(responseFrame(subscribe, threadsResult([])));
        await flush();
      }
      expect(target.state.phase).toBe('ready');
      expect(target.state.address).toBe(vpn);

      const before = factory.connections.length;
      const probing = target.reprobeRoutes();
      await flush();
      // A throwaway connection probed the earlier LAN route…
      expect(factory.connections.length).toBe(before + 1);
      expect(factory.last.url).toBe(`ws://${lan}/`);
      factory.last.open();
      await flush();
      factory.last.receive(authenticatedFrame());
      await flush();
      await probing;
      // …and the working connection moved there instead of staying on the VPN.
      expect(factory.last.url).toBe(`ws://${lan}/`);
      expect(factory.connections.length).toBeGreaterThan(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});
