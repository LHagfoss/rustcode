import type { AcpConnection } from "../acp/jsonrpc";
import { refreshMachineThreads } from "./machines";
import { refreshSessions } from "./sessionSync";

const revisions = new WeakMap<AcpConnection, Map<string, number>>();
const scheduled = new Set<string>();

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
