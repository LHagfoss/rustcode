/**
 * Gives the runtime a CSPRNG for sealed connections (`noise.ts` reads
 * `crypto.getRandomValues`). Hermes has none of its own, so `expo-crypto`'s
 * native one is installed where it is missing. Imported once, first thing, by
 * the root layout; the rest of `src/remote/` stays free of Expo modules.
 */
import { getRandomValues } from 'expo-crypto';

const scope = globalThis as { crypto?: { getRandomValues?: unknown } };
if (typeof scope.crypto?.getRandomValues !== 'function') {
  scope.crypto = Object.assign(scope.crypto ?? {}, { getRandomValues });
}
