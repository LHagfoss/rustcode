/**
 * The paired hosts this install knows, and which one it uses by default.
 *
 * The non-secret index is one JSON document (`rustcode.hosts.v1`); each token
 * sits in the secure store under its own key, so forgetting a host deletes its
 * secret alone. A corrupt or older index never breaks the app: what it cannot
 * read is dropped, and an unreadable document becomes an empty list.
 *
 * A vanilla zustand store (like `connection/store.ts`) keeps the list the UI
 * renders; `useHosts` in `connection/app-connection.ts` selects from it.
 */
import { createStore, type StoreApi } from 'zustand/vanilla';

import { relayAddresses } from '@/remote/relay-address';

import { classifyAddress, mergeRelays, mergeRoutes, promoteRoute, routesFrom } from './routes';

import type { HostRoute } from '@/remote/protocol';

import type { HostsStorage, KeyValueStorage } from './storage';
import {
  type HostSummary,
  type SavedHost,
  isHostSummary,
  summaryOf,
} from './types';

/** The index document, and the key each host's token is stored under. */
export const HOSTS_INDEX_KEY = 'rustcode.hosts.v1';
export const HOST_TOKEN_PREFIX = 'rustcode.host-token.';

/** The version of the index document this app writes. */
const INDEX_VERSION = 1;

export interface HostsState {
  /** The paired hosts, newest use first. */
  hosts: HostSummary[];
  /** The host an auto-connect should use, when one is remembered. */
  lastGatewayId?: string;
  /** Whether the index has been read at least once. */
  loaded: boolean;
  /** Why the last storage operation failed; the in-memory state still stands. */
  error?: string;
}

export const INITIAL_HOSTS_STATE: HostsState = { hosts: [], loaded: false };

interface HostsIndex {
  version: number;
  lastGatewayId?: string;
  hosts: HostSummary[];
}

/**
 * A host's token is stored under a key derived from its gateway id, because
 * the secure stores accept a limited character set and a bounded length.
 */
export function tokenKeyFor(gatewayId: string): string {
  const safe = gatewayId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);
  return `${HOST_TOKEN_PREFIX}${safe}`;
}

/** The state a fresh store starts from, for tests that share a fixture. */
export function createHostsStore(initial: Partial<HostsState> = {}): StoreApi<HostsState> {
  return createStore<HostsState>()(() => ({ ...INITIAL_HOSTS_STATE, ...initial }));
}

export interface HostStoreOptions {
  now?: () => number;
}

export class HostStore {
  readonly store: StoreApi<HostsState>;

  private readonly metadata: KeyValueStorage;
  private readonly secrets: KeyValueStorage;
  private readonly now: () => number;

  constructor(storage: HostsStorage, options: HostStoreOptions = {}) {
    this.metadata = storage.metadata;
    this.secrets = storage.secrets;
    this.now = options.now ?? (() => Date.now());
    this.store = createHostsStore();
  }

  get state(): HostsState {
    return this.store.getState();
  }

  subscribe(listener: (state: HostsState) => void): () => void {
    return this.store.subscribe(listener);
  }

  /** Reads the index. Idempotent, and safe to call again after a pairing. */
  async load(): Promise<void> {
    const index = await this.readIndex();
    this.store.setState({
      hosts: sortForDisplay(index.hosts),
      lastGatewayId: index.lastGatewayId,
      loaded: true,
      error: undefined,
    });
  }

  /** Adds or replaces a host, token first so the index never names a tokenless host. */
  async save(host: SavedHost): Promise<void> {
    const index = await this.readIndex();
    // A host that took this device's key keeps no token: none is stored, and
    // one left from before the key is removed.
    await this.write(`secret of ${host.gatewayId}`, () =>
      host.token
        ? this.secrets.setItem(tokenKeyFor(host.gatewayId), host.token)
        : this.secrets.removeItem(tokenKeyFor(host.gatewayId)),
    );
    const others = index.hosts.filter((entry) => entry.gatewayId !== host.gatewayId);
    const next: HostsIndex = {
      version: INDEX_VERSION,
      lastGatewayId: index.lastGatewayId ?? host.gatewayId,
      hosts: [summaryOf(host), ...others],
    };
    await this.writeIndex(next);
  }

  /** The full record, with its token, for connecting. */
  async get(gatewayId: string): Promise<SavedHost | undefined> {
    const index = await this.readIndex();
    const summary = index.hosts.find((entry) => entry.gatewayId === gatewayId);
    if (!summary) return undefined;
    if (summary.keyAuth) return { ...summary, token: '' };
    const token = await this.secrets.getItem(tokenKeyFor(gatewayId));
    if (!token) return undefined;
    return { ...summary, token };
  }

  /** The host to connect to on launch: the last one used, else the newest. */
  async lastUsed(): Promise<SavedHost | undefined> {
    const index = await this.readIndex();
    const known = index.lastGatewayId
      ? index.hosts.find((entry) => entry.gatewayId === index.lastGatewayId)
      : undefined;
    const chosen = known ?? sortForDisplay(index.hosts)[0];
    return chosen ? this.get(chosen.gatewayId) : undefined;
  }

  /**
   * Remembers a successful connection; called whenever one becomes ready.
   * `address` is the one that answered: it is dialled first next time, and
   * the route it replaces moves behind it.
   */
  async markUsed(gatewayId: string, address?: string): Promise<void> {
    const index = await this.readIndex();
    const at = this.now();
    const next: HostsIndex = {
      version: INDEX_VERSION,
      lastGatewayId: gatewayId,
      hosts: index.hosts.map((entry) => {
        if (entry.gatewayId !== gatewayId) return entry;
        const updated = { ...entry, lastUsedAt: at, needsPairing: false };
        return address
          ? withRoutes(updated, promoteRoute(entry.routes ?? routesFrom(entry.address), address))
          : updated;
      }),
    };
    await this.writeIndex(next);
  }

  /**
   * Adds addresses the host was seen at (a Bonjour record) or reported in a
   * handshake, as routes of the same Mac. Runs of the whole list, because a
   * host's handshake names its LAN, VPN and host-name addresses together.
   * Nothing is written when the list would not change.
   */
  async addRoutes(gatewayId: string, routes: readonly HostRoute[]): Promise<void> {
    const index = await this.readIndex();
    const entry = index.hosts.find((host) => host.gatewayId === gatewayId);
    if (!entry) return;
    const known = mergeRoutes(entry.routes ?? routesFrom(entry.address, entry.alternates));
    const merged = mergeRoutes(routes, known);
    if (
      merged.length === known.length &&
      merged.every((route, index) => route.address === known[index]?.address)
    ) {
      return;
    }
    await this.writeIndex({
      ...index,
      hosts: index.hosts.map((host) =>
        host.gatewayId === gatewayId ? withRoutes(host, merged) : host,
      ),
    });
  }

  /**
   * Adds relays the host reported (`relay` routes), in front of the ones
   * already known. Nothing is written when the list would not change.
   */
  async addRelays(gatewayId: string, relays: readonly string[]): Promise<void> {
    const index = await this.readIndex();
    const entry = index.hosts.find((host) => host.gatewayId === gatewayId);
    if (!entry) return;
    const known = entry.relays ?? [];
    const merged = mergeRelays(known, relays);
    if (merged.length === known.length && merged.every((relay, at) => relay === known[at])) {
      return;
    }
    await this.writeIndex({
      ...index,
      hosts: index.hosts.map((host) =>
        host.gatewayId === gatewayId ? { ...host, relays: merged } : host,
      ),
    });
  }

  /**
   * The host stored this install's public key: from now on it signs in with
   * the device key. The token it held is refused by the host from here on, so
   * it is deleted from the secure store.
   */
  async markKeyRegistered(gatewayId: string): Promise<void> {
    const index = await this.readIndex();
    const entry = index.hosts.find((host) => host.gatewayId === gatewayId);
    if (!entry || entry.keyAuth) return;
    await this.writeIndex({
      ...index,
      hosts: index.hosts.map((host) =>
        host.gatewayId === gatewayId ? { ...host, keyAuth: true } : host,
      ),
    });
    await this.write(`secret of ${gatewayId}`, () =>
      this.secrets.removeItem(tokenKeyFor(gatewayId)),
    );
  }

  /**
   * Adds addresses the host was seen at, without a kind (a Bonjour record).
   * Kept for callers that only have addresses; `addRoutes` is the general
   * form.
   */
  async addAddresses(gatewayId: string, addresses: readonly string[]): Promise<void> {
    const index = await this.readIndex();
    const entry = index.hosts.find((host) => host.gatewayId === gatewayId);
    if (!entry) return;
    const known = entry.routes ?? routesFrom(entry.address, entry.alternates);
    const merged = mergeRoutes(
      known,
      addresses.map((address) => ({ address, kind: classifyAddress(address) })),
    );
    if (merged.length === known.length) return;
    await this.writeIndex({
      ...index,
      hosts: index.hosts.map((host) =>
        host.gatewayId === gatewayId ? withRoutes(host, merged) : host,
      ),
    });
  }

  /**
   * The host refused this device's token, or the pairing ended: remember that
   * connecting cannot work until the device pairs again, and delete the token
   * the host no longer accepts (the contract asks for that). The entry stays,
   * so the screen can offer "Pair again" with its address.
   */
  async markNeedsPairing(gatewayId: string): Promise<void> {
    const index = await this.readIndex();
    if (!index.hosts.some((entry) => entry.gatewayId === gatewayId)) return;
    await this.write(`secret of ${gatewayId}`, () =>
      this.secrets.removeItem(tokenKeyFor(gatewayId)),
    );
    const next: HostsIndex = {
      version: INDEX_VERSION,
      lastGatewayId: index.lastGatewayId,
      hosts: index.hosts.map((entry) =>
        entry.gatewayId === gatewayId ? { ...entry, needsPairing: true } : entry,
      ),
    };
    await this.writeIndex(next);
  }

  /** Removes a host and its token. */
  async forget(gatewayId: string): Promise<void> {
    const index = await this.readIndex();
    const hosts = index.hosts.filter((entry) => entry.gatewayId !== gatewayId);
    await this.write(`secret of ${gatewayId}`, () =>
      this.secrets.removeItem(tokenKeyFor(gatewayId)),
    );
    const lastGatewayId =
      index.lastGatewayId === gatewayId ? sortForDisplay(hosts)[0]?.gatewayId : index.lastGatewayId;
    await this.writeIndex({ version: INDEX_VERSION, lastGatewayId, hosts });
  }

  private async readIndex(): Promise<HostsIndex> {
    let raw: string | null;
    try {
      raw = await this.metadata.getItem(HOSTS_INDEX_KEY);
    } catch {
      return emptyIndex();
    }
    if (!raw) return emptyIndex();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return emptyIndex();
    }
    if (typeof parsed !== 'object' || parsed === null) return emptyIndex();
    const source = parsed as Record<string, unknown>;
    const hosts = Array.isArray(source.hosts)
      ? source.hosts.filter(isHostSummary).map(normaliseSummary)
      : [];
    const lastGatewayId =
      typeof source.lastGatewayId === 'string' &&
      hosts.some((entry) => entry.gatewayId === source.lastGatewayId)
        ? (source.lastGatewayId as string)
        : undefined;
    return { version: INDEX_VERSION, lastGatewayId, hosts };
  }

  private async writeIndex(index: HostsIndex): Promise<void> {
    const hosts = sortForDisplay(index.hosts);
    const stored = await this.write('hosts index', () =>
      this.metadata.setItem(HOSTS_INDEX_KEY, JSON.stringify({ ...index, hosts })),
    );
    if (!stored) return;
    this.store.setState({
      hosts,
      lastGatewayId: index.lastGatewayId,
      loaded: true,
      error: undefined,
    });
  }

  /**
   * One storage write. A failed write is reported in the store (`error`) but
   * does not throw at the caller, and the in-memory list is left as it was:
   * the next write (or a relaunch) retries.
   */
  private async write(what: string, action: () => Promise<void>): Promise<boolean> {
    try {
      await action();
      return true;
    } catch (error) {
      this.store.setState({
        error: `${what} could not be stored: ${error instanceof Error ? error.message : String(error)}`,
      });
      return false;
    }
  }
}

/**
 * A host with its routes replaced. `address` is always the first route, and
 * `alternates` mirrors the rest so a record stays readable to an older build.
 */
function withRoutes(host: HostSummary, routes: readonly HostRoute[]): HostSummary {
  const { alternates: _previous, ...rest } = host;
  const ordered = [...routes];
  const [first, ...rest2] = ordered;
  if (!first) return rest;
  return {
    ...rest,
    address: first.address,
    routes: ordered,
    ...(rest2.length > 0 ? { alternates: rest2.map((route) => route.address) } : {}),
  };
}

function emptyIndex(): HostsIndex {
  return { version: INDEX_VERSION, hosts: [] };
}

/** Newest use first, then newest pairing; what the hosts screen lists. */
function sortForDisplay(hosts: HostSummary[]): HostSummary[] {
  return [...hosts].sort(
    (left, right) =>
      (right.lastUsedAt ?? right.pairedAt) - (left.lastUsedAt ?? left.pairedAt),
  );
}

/** Drops unknown fields an older or newer build may have written. */
function normaliseSummary(host: HostSummary): HostSummary {
  // A record written before `routes` existed keeps its address and fallbacks:
  // they become routes, one per address, with the kind each address implies.
  const stored = Array.isArray(host.routes)
    ? host.routes.filter(
        (route) =>
          typeof route === 'object' &&
          route !== null &&
          typeof (route as { address?: unknown }).address === 'string',
      )
    : [];
  const routes =
    stored.length > 0 ? mergeRoutes(stored) : routesFrom(host.address, host.alternates ?? []);
  const [primary, ...fallbacks] = routes;
  return {
    gatewayId: host.gatewayId,
    address: primary?.address ?? host.address,
    routes,
    alternates: fallbacks.length > 0 ? fallbacks.map((route) => route.address) : undefined,
    deviceId: host.deviceId,
    name: host.name,
    hostName: host.hostName,
    deviceName: host.deviceName,
    pairedAt: host.pairedAt,
    lastUsedAt: host.lastUsedAt,
    expiresAt: host.expiresAt,
    sealedKey: typeof host.sealedKey === 'string' && host.sealedKey ? host.sealedKey : undefined,
    relays: Array.isArray(host.relays) && relayAddresses(host.relays).length > 0
      ? relayAddresses(host.relays)
      : undefined,
    keyAuth: host.keyAuth === true ? true : undefined,
    needsPairing: host.needsPairing === true ? true : undefined,
  };
}
