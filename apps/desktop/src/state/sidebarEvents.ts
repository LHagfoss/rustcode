import type { AcpConnection } from "../acp/jsonrpc";
import type { ThreadStatus } from "../acp/v2";
import { refreshMachineThreads } from "./machines";
import { refreshSessions } from "./sessionSync";

const revisions = new WeakMap<AcpConnection, Map<string, number>>();
const scheduled = new Set<string>();
const statusEffects = new Map<string, (status: ThreadStatus | undefined) => boolean>();

export function watchUnorderedStatus(
  id: string,
  effect: (status: ThreadStatus | undefined) => boolean,
): void {
  statusEffects.set(id, effect);
}

export function forgetUnorderedStatus(id: string): void {
  statusEffects.delete(id);
}

export function captureUnorderedStatuses() {
  const before = new Map(statusEffects);
  return (id: string, status: ThreadStatus | undefined): void => {
    const effect = before.get(id);
    if (effect && statusEffects.get(id) === effect && effect(status)) statusEffects.delete(id);
  };
}

export function resetSidebarEventsForTests(): void {
  statusEffects.clear();
}

export function sidebarEventOrder(
  connection: AcpConnection | null,
  id: string,
  field: "status" | "snooze" | "folder",
  revision: unknown,
): "new" | "stale" | "unversioned" {
  if (!connection || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
    return "unversioned";
  let seen = revisions.get(connection);
  if (!seen) {
    seen = new Map();
    revisions.set(connection, seen);
  }
  const key = `${field}:${id}`;
  if ((seen.get(key) ?? 0) >= revision) return "stale";
  seen.set(key, revision);
  return "new";
}

export function requestSidebarRefresh(host: string): void {
  if (scheduled.has(host)) return;
  scheduled.add(host);
  queueMicrotask(() => {
    scheduled.delete(host);
    if (host) refreshMachineThreads(host);
    else void refreshSessions({ quiet: true });
  });
}
