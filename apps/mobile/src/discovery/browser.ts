/**
 * The Bonjour browser: `react-native-zeroconf` looking for `_rustcode._tcp`.
 *
 * The native module exists only in a development or store build; Expo Go and
 * the web have none, and its constructor throws there. `browseMacs` loads it
 * first and answers `undefined` instead, so the screen shows no list rather
 * than crashing. Every resolved record goes through the pure parser in
 * `records.ts`.
 *
 * The module is not looked up in `NativeModules`: under React Native's New
 * Architecture (the default since Expo SDK 53) a legacy module is reached
 * through its TurboModule half and no longer has to appear in that object, so
 * gating on `NativeModules.RNZeroconf` silently disabled discovery on every
 * new-architecture build. Loading the library and constructing it inside a
 * `try` is the check itself: it throws where the native half is missing.
 */
import { useEffect, useState } from 'react';
import { Platform } from 'react-native';

import {
  type DiscoveredMac,
  type ResolvedService,
  SERVICE,
  parseDiscoveredMac,
  removeMac,
  upsertMac,
} from './records';

interface ZeroconfLike {
  on(event: 'resolved', listener: (service: ResolvedService) => void): unknown;
  on(event: 'remove', listener: (name: string) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  scan(options: { type: string; protocol: string; domain: string }): void;
  stop(): void;
  removeDeviceListeners(): void;
  removeAllListeners(): unknown;
}

/** Probed once: a missing native half will not appear later in the same build. */
let probed = false;
let Zeroconf: (new () => ZeroconfLike) | undefined;

/**
 * The library's class, or `undefined` where its native half is missing. The
 * probe constructs one browser and throws it away, so a module that loads but
 * has no native half behind its methods is caught here, once, rather than in
 * the middle of a scan.
 */
function loadZeroconf(): (new () => ZeroconfLike) | undefined {
  if (Platform.OS === 'web') return undefined;
  if (probed) return Zeroconf;
  probed = true;
  try {
    // Required lazily: the module reads its native half when it loads.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const module = require('react-native-zeroconf') as {
      default?: new () => ZeroconfLike;
    };
    const candidate = module.default ?? (module as unknown as new () => ZeroconfLike);
    if (typeof candidate !== 'function') return undefined;
    // A successful construction is the only reliable proof that the native
    // half is there: `NativeModules` does not list it under the New
    // Architecture. The probe's event listeners are taken down again, so a
    // discarded browser does not keep the process alive.
    const probe = new candidate();
    probe.removeDeviceListeners();
    Zeroconf = candidate;
  } catch {
    Zeroconf = undefined;
  }
  return Zeroconf;
}

/**
 * Browses until the returned function is called, reporting the full list each
 * time it changes. Answers `undefined` when this build cannot browse at all.
 */
export function browseMacs(onChange: (macs: DiscoveredMac[]) => void): (() => void) | undefined {
  const Zeroconf = loadZeroconf();
  if (!Zeroconf) return undefined;

  let zeroconf: ZeroconfLike;
  try {
    zeroconf = new Zeroconf();
  } catch {
    return undefined;
  }

  let macs: DiscoveredMac[] = [];
  let stopped = false;
  zeroconf.on('resolved', (service) => {
    if (stopped) return;
    const mac = parseDiscoveredMac(service);
    if (!mac) return;
    macs = upsertMac(macs, mac);
    onChange(macs);
  });
  zeroconf.on('remove', (name) => {
    if (stopped || typeof name !== 'string') return;
    const next = removeMac(macs, name);
    if (next.length === macs.length) return;
    macs = next;
    onChange(macs);
  });
  // A refused Local Network permission or a failed resolve leaves the list as
  // it is; typing the address stays possible.
  zeroconf.on('error', () => undefined);

  try {
    zeroconf.scan({ ...SERVICE });
  } catch {
    stopped = true;
    safely(() => zeroconf.removeDeviceListeners());
    return undefined;
  }

  return () => {
    if (stopped) return;
    stopped = true;
    safely(() => zeroconf.stop());
    safely(() => zeroconf.removeDeviceListeners());
    safely(() => zeroconf.removeAllListeners());
  };
}

function safely(action: () => void): void {
  try {
    action();
  } catch {
    // Tearing down a browser that already stopped is not an error worth showing.
  }
}

/** Whether this build has the native browser; false in Expo Go and on the web. */
export function canBrowse(): boolean {
  return loadZeroconf() !== undefined;
}

/** The Macs on the network, browsed while `enabled`, for one screen. */
export function useDiscoveredMacs(enabled = true): DiscoveredMac[] {
  const [macs, setMacs] = useState<DiscoveredMac[]>([]);

  useEffect(() => {
    if (!enabled) return undefined;
    const stop = browseMacs(setMacs);
    return () => {
      stop?.();
      setMacs([]);
    };
  }, [enabled]);

  return macs;
}
