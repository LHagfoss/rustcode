/**
 * Which model rows Settings › Statistics leaves out, kept in app storage so the shortlist a user
 * keeps survives a restart and every window of the app. A hidden model still counts in its
 * harness's row and in the period's totals: hiding shortens the table, it never changes a number.
 */

import { useCallback, useMemo } from "react";
import { usePref } from "./sidebarPrefs";

/** Where the hidden model keys live in app storage. */
export const HIDDEN_MODELS_PREF = "rustcode.usage.hiddenModels";

/** No hidden models, as one value that never changes identity. */
const NONE: readonly string[] = [];

/** A model row's identity across periods: the harness that ran it and the id the store recorded. */
export function modelKey(harness: string, model: string): string {
  return `${harness}/${model}`;
}

/** Stored keys as a set, dropping anything that is not a key. */
export function hiddenKeys(raw: unknown): ReadonlySet<string> {
  return new Set(
    Array.isArray(raw) ? raw.filter((key): key is string => typeof key === "string" && key !== "") : [],
  );
}

/** The hidden keys with `key` added or removed, or the same set when it is already so. */
export function withHidden(hidden: ReadonlySet<string>, key: string, hide: boolean): ReadonlySet<string> {
  if (hidden.has(key) === hide) return hidden;
  const next = new Set(hidden);
  if (hide) next.add(key);
  else next.delete(key);
  return next;
}

/** The hidden model keys, and a setter every window shares. */
export function useHiddenModels(): readonly [ReadonlySet<string>, (next: ReadonlySet<string>) => void] {
  const [raw, write] = usePref<unknown>(HIDDEN_MODELS_PREF, NONE);
  const hidden = useMemo(() => hiddenKeys(raw), [raw]);
  const set = useCallback((next: ReadonlySet<string>) => write([...next].sort()), [write]);
  return [hidden, set] as const;
}
