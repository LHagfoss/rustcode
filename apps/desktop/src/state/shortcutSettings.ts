import { APP_COMMANDS, type AppCommand, assignBinding } from "../lib/keys";
import { STORAGE, store } from "./appState";
import { useApp } from "./store";

/**
 * Rebinds a command; the caller has already checked the binding (lib/keys.ts). A command that
 * answered the key loses it, and is returned so the page can say where the key came from.
 */
export function setShortcut(id: string, binding: string): AppCommand[] {
  const { overrides, taken } = assignBinding(useApp.getState().shortcuts, id, binding);
  useApp.setState({ shortcuts: overrides });
  store(STORAGE.shortcuts, JSON.stringify(overrides));
  return taken;
}

/** Drops a command's override: its default binding is back, taken from whoever had it since. */
export function resetShortcut(id: string): AppCommand[] {
  const own = APP_COMMANDS.find((command) => command.id === id);
  if (own?.binding) return setShortcut(id, own.binding);
  const next = { ...useApp.getState().shortcuts };
  delete next[id];
  useApp.setState({ shortcuts: next });
  store(STORAGE.shortcuts, JSON.stringify(next));
  return [];
}
