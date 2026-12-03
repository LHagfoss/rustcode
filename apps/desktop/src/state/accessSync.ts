// The engine answers what a thread's access covers, so a turn goes on while this computer sleeps
// (`rustcode/engine/src/acp/clients_access.rs`). It therefore has to hear of a change made while a
// turn runs: now, or once its machine is back.

import { Method } from "../acp/types";
import { permissionModeOf } from "./approvals";
import type { PermissionMode } from "./permissions";
import { connectionForThread, useApp } from "./store";
import { isRunning } from "./thread";
import { splitThreadKey } from "./threadKeys";

/** The access each thread's engine last got from this app; undefined when the first report is still owed. */
const reported = new Map<string, PermissionMode | undefined>();

/** The access a prompt carries, kept as what its engine knows. */
export function promptAccess(id: string): { access: PermissionMode; accessUpdates: true } {
  const access = permissionModeOf(useApp.getState(), id);
  reported.set(id, access);
  return { access, accessUpdates: true };
}

/** Tell the engines about threads whose access is no longer what they were told. */
export function syncAccess() {
  const state = useApp.getState();
  const running = Object.keys(state.threads).filter((id) => isRunning(state.threads[id]!));
  for (const id of new Set([...reported.keys(), ...running])) {
    const access = permissionModeOf(state, id);
    const before = reported.get(id);
    const conn = connectionForThread(id);
    if (before === access) continue;
    reported.set(id, conn ? access : before);
    if (!conn) continue;
    conn.request(Method.sessionAccess, { sessionId: splitThreadKey(id).id, access }, 10_000).catch(() => {
      if (reported.get(id) === access) reported.set(id, before);
    });
  }
}
