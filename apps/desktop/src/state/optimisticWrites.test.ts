import { expect, test } from "bun:test";
import { optimisticWrites } from "./optimisticWrites";

test("a failed save leaves the newer choice visible and allows it to save next", async () => {
  const { useWrites, keyOf, save } = optimisticWrites<boolean>();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const key = keyOf("this", "codex");
  const pending = () => useWrites.getState().pending[key]?.value;

  const off = save("this", "codex", false, () => first.promise);
  expect(pending()).toBe(false);
  const on = save("this", "codex", true, () => {
    secondStarted.resolve();
    return second.promise;
  });
  const failure = off.catch((error) => error);
  expect(pending()).toBe(true);

  first.reject(new Error("Save refused"));
  expect(await failure).toEqual(new Error("Save refused"));
  await secondStarted.promise;
  expect(pending()).toBe(true);
  second.resolve();
  await on;
  expect(pending()).toBeUndefined();
});

test("machines settle independently and a refused change drops only its own pending value", async () => {
  const { useWrites, keyOf, save } = optimisticWrites<boolean>();
  const local = Promise.withResolvers<void>();
  const remote = Promise.withResolvers<void>();
  const localSave = save("this", "codex", false, () => local.promise);
  const remoteSave = save("studio", "codex", false, () => remote.promise);
  const failure = remoteSave.catch((error) => error);

  remote.reject(new Error("Disconnected"));
  expect(await failure).toEqual(new Error("Disconnected"));
  expect(useWrites.getState().pending).toEqual({ [keyOf("this", "codex")]: { value: false } });

  local.resolve();
  await localSave;
  expect(useWrites.getState().pending).toEqual({});
});
