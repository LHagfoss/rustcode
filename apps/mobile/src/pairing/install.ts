/**
 * The one identifier this install keeps across pairings.
 *
 * The host uses `install_id` to replace an earlier device record of the same
 * app install, so pairing again does not pile up devices and does not leave a
 * stale token behind. It is random, not derived from the user, and it is the
 * only thing this module needs from storage.
 */
import type { KeyValueStorage } from '@/hosts/storage';

export const INSTALL_ID_KEY = 'rustcode.install-id';

/** The contract's bounds: 16 to 128 printable ASCII characters. */
const VALID_INSTALL_ID = /^[\x20-\x7e]{16,128}$/;

/**
 * Reads this install's id, generating and storing one the first time. A stored
 * value outside the contract's bounds is replaced rather than sent (the host
 * would ignore it and add a second device record).
 */
export async function getOrCreateInstallId(
  storage: KeyValueStorage,
  generate: () => string = randomInstallId,
): Promise<string> {
  let stored: string | null = null;
  try {
    stored = await storage.getItem(INSTALL_ID_KEY);
  } catch {
    // An unreadable secure store is not fatal: a fresh id still pairs.
  }
  if (stored && VALID_INSTALL_ID.test(stored)) return stored;

  const created = generate();
  if (!VALID_INSTALL_ID.test(created)) {
    throw new Error('the generated install id is not a valid identifier');
  }
  try {
    await storage.setItem(INSTALL_ID_KEY, created);
  } catch {
    // Pairing works with an unstored id; the next launch simply pairs afresh.
  }
  return created;
}

/** A random UUID when the runtime has one, else 32 random hex characters. */
export function randomInstallId(): string {
  const crypto = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (crypto?.randomUUID) return crypto.randomUUID();
  let hex = '';
  for (let index = 0; index < 32; index += 1) {
    hex += Math.floor(Math.random() * 16).toString(16);
  }
  return hex;
}
