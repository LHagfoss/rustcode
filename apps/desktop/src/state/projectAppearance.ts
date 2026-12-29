import type { AcpConnection } from "../acp/jsonrpc";
import { V2Method } from "../acp/v2";

const icons = new Map<string, Map<string, string>>();
const sent = new WeakMap<AcpConnection, { machine: string; icons: Map<string, string> }>();
let notify: (() => void) | undefined;

export function onProjectAppearanceChanged(callback: () => void) {
  notify = callback;
}

export function recordProjectIcon(host: string, path: string, value: string) {
  if (!path || path.length > 1024 || value.length > 32 * 1024) return;
  const entries = icons.get(host) ?? new Map<string, string>();
  if (entries.get(path) === value) return;
  entries.set(path, value);
  icons.set(host, entries);
  notify?.();
}

export async function publishAppearance(connection: AcpConnection, host: string, machine: string) {
  const before = sent.get(connection) ?? { machine: "", icons: new Map<string, string>() };
  const updates: [string, string][] = [];
  let size = 0;
  for (const [path, icon] of icons.get(host) ?? []) {
    if (before.icons.get(path) === icon) continue;
    size += path.length * 6 + icon.length + 8;
    if (size > 128 * 1024) break;
    updates.push([path, icon]);
  }
  if (!updates.length && machine === before.machine) return;
  await connection.request(
    V2Method.folderSync,
    { appearance: { machine, icons: Object.fromEntries(updates) } },
    10_000,
  );
  for (const [path, icon] of updates) before.icons.set(path, icon);
  sent.set(connection, { machine, icons: before.icons });
  if (size > 128 * 1024) notify?.();
}
