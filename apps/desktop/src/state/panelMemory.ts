import { type SetStateAction, useCallback } from "react";
import { create, type StoreApi, type UseBoundStore } from "zustand";

export function createPanelMemory<T>() {
  return create<ReadonlyMap<string, T>>(() => new Map());
}

export function usePanelMemory<T>(
  values: UseBoundStore<StoreApi<ReadonlyMap<string, T>>>,
  key: string,
  initial: T,
) {
  const value = values((state) => (state.has(key) ? state.get(key)! : initial));
  const setValue = useCallback(
    (update: SetStateAction<T>) => {
      values.setState((state) => {
        const next = new Map(state);
        const current = state.has(key) ? state.get(key)! : initial;
        next.delete(key);
        next.set(key, typeof update === "function" ? (update as (value: T) => T)(current) : update);
        if (next.size > 100) next.delete(next.keys().next().value!);
        return next;
      }, true);
    },
    [key, initial, values],
  );
  return [value, setValue] as const;
}
