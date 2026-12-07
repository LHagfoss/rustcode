import { create } from "zustand";

export function optimisticWrites<Value>() {
  type Write = { value: Value };
  const useWrites = create<{ pending: Record<string, Write | undefined> }>(() => ({ pending: {} }));
  const queues = new Map<string, Promise<unknown>>();
  const keyOf = (group: string, field: string) => JSON.stringify([group, field]);

  function save<Result>(group: string, field: string, value: Value, write: () => Promise<Result>) {
    const key = keyOf(group, field);
    const intent = { value };
    const prior = queues.get(group) ?? Promise.resolve();
    const task = prior.then(write, write).finally(() => {
      if (queues.get(group) === task) queues.delete(group);
      useWrites.setState((state) => {
        if (state.pending[key] !== intent) return state;
        const pending = { ...state.pending };
        delete pending[key];
        return { pending };
      });
    });
    queues.set(group, task);
    useWrites.setState((state) => ({ pending: { ...state.pending, [key]: intent } }));
    return task;
  }

  return { useWrites, keyOf, save };
}
