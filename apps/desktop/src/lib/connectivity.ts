import { useSyncExternalStore } from "react";

type NetworkEvents = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/** Whether the browser believes this computer or phone has a network at all. */
export function isOnline(): boolean {
  if (typeof navigator === "undefined" || typeof navigator.onLine !== "boolean") return true;
  return navigator.onLine;
}

/** Watch the browser's online and offline events: a phone loses and gains its network on its own. */
export function subscribeOnline(
  listener: () => void,
  target: NetworkEvents = globalThis as unknown as NetworkEvents,
): () => void {
  target.addEventListener("online", listener);
  target.addEventListener("offline", listener);
  return () => {
    target.removeEventListener("online", listener);
    target.removeEventListener("offline", listener);
  };
}

export function useOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, isOnline, () => true);
}
