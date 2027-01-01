import { type AcpConnection, type Json, obj, str } from "../acp/jsonrpc";
import { V2Method } from "../acp/v2";
import { appPlatform } from "../lib/platform";
import { useFleet } from "./fleet";
import {
  type FolderRows,
  groupRows,
  layoutRows,
  localKey,
  mergeRows,
  projectFolders,
  recordLayout,
  recordOrder,
} from "./folderReplica";
import { localIdentity, machineGlyph, machineLinks, onMachineLinks, platformIcon } from "./machines";
import { onProjectAppearanceChanged, publishAppearance } from "./projectAppearance";
import { PREF, readPref, writePref } from "./sidebarPrefs";
import { applySectionOrder, onManualOrder } from "./threadActions";
import { applyFolders, onFoldersSaved, readLayout } from "./threadFolders";
import { LOCAL_HOST } from "./threadKeys";
import { connectionFor } from "./threadMachines";
import { whenPrimaryWindow } from "./windowRole";

const storage = "rustcode.folderSync.v1";

function validRows(value: unknown): value is FolderRows {
  const rows = obj(value);
  return (
    !!rows &&
    Object.entries(rows).every(([key, raw]) => {
      const row = obj(raw);
      if (
        !row ||
        typeof row.stamp !== "string" ||
        !/^\d{14}[a-f0-9-]{36}$/.test(row.stamp) ||
        !Number.isSafeInteger(row.rank)
      )
        return false;
      if (/^order:(pinned|threads|working|settled|snoozed)$/.test(key))
        return Array.isArray(row.ids) && row.ids.every((id) => typeof id === "string" && id.includes("/"));
      if (row.ids !== undefined) return false;
      if (/^folder-[a-zA-Z0-9-]+$/.test(key))
        return (
          row.folder === undefined &&
          (row.label === undefined || typeof row.label === "string") &&
          (row.repository === undefined || typeof row.repository === "string")
        );
      return (
        key.includes("/") &&
        row.label === undefined &&
        (row.folder === undefined || typeof row.folder === "string")
      );
    })
  );
}

export function folderExchange() {
  const known = new WeakMap<AcpConnection, { revision: string; rows: FolderRows }>();
  async function send(connection: AcpConnection, rows: FolderRows): Promise<FolderRows | undefined> {
    const before = known.get(connection);
    const updates = !before
      ? {}
      : Object.fromEntries(
          Object.entries(rows).filter(([key, row]) => (before.rows[key]?.stamp ?? "") < row.stamp),
        );
    const answer = obj(
      await connection.request<Json>(
        V2Method.folderSync,
        {
          revision: before?.revision ?? null,
          rows: layoutRows(updates, false),
          groups: layoutRows(updates, true),
        },
        10_000,
      ),
    );
    const revision = str(answer?.revision);
    const rowsReceived = answer?.rows;
    const groupsReceived = answer?.groups ?? {};
    if (rowsReceived !== undefined && !(validRows(rowsReceived) && validRows(groupsReceived))) return;
    const received = rowsReceived && { ...rowsReceived, ...groupRows(groupsReceived as FolderRows) };
    if (revision === undefined || (!received && before?.revision !== revision)) return;
    if (received) known.set(connection, { revision, rows: received });
    if (!before && received && mergeRows(received, rows) !== received) {
      return mergeRows(received, (await send(connection, rows)) ?? {});
    }
    return received;
  }
  return send;
}

export function startFolderSync() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exchange = folderExchange();
  const reading = new WeakSet<AcpConnection>();
  const pending = new WeakSet<AcpConnection>();
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(sync, 120);
  };
  function seedLayouts(self: string) {
    return recordLayout(
      recordLayout({}, readLayout(false), self, false, true),
      readLayout(true),
      self,
      true,
      true,
    );
  }
  function replica(self: string) {
    const saved = readPref<FolderRows | null>(storage, null);
    if (saved) return saved;
    const seed = seedLayouts(self);
    writePref(storage, seed);
    return seed;
  }
  async function visit(
    connection: AcpConnection,
    self: string,
    rows: FolderRows,
    host: string,
    glyph: string,
  ) {
    if (reading.has(connection)) {
      pending.add(connection);
      return;
    }
    reading.add(connection);
    try {
      const received = await exchange(connection, rows);
      await publishAppearance(connection, host, glyph).catch(() => undefined);
      if (!received || readPref(PREF.selfHost, "") !== self) return;
      const before = replica(self);
      const next = mergeRows(before, received);
      if (next === before) return;
      writePref(storage, next);
      for (const [key, row] of Object.entries(next)) {
        if (row.ids && row !== before[key])
          applySectionOrder(
            key.slice(6),
            row.ids.map((id) => localKey(id, self)),
          );
      }
      for (const manual of [false, true])
        applyFolders(projectFolders(layoutRows(next, manual), readLayout(manual), self), manual);
      soon();
    } catch {
      return;
    } finally {
      reading.delete(connection);
      if (pending.delete(connection)) soon();
    }
  }
  function sync() {
    const self = readPref<string>(PREF.selfHost, "");
    if (!self) return;
    const rows = replica(self);
    const local = connectionFor(LOCAL_HOST);
    const platform = appPlatform();
    const glyph = localIdentity().icon ?? platformIcon(platform === "mac" ? "macos" : platform);
    if (local) void visit(local, self, rows, LOCAL_HOST, glyph);
    for (const { connection, machine } of machineLinks()) {
      if (connection) void visit(connection, self, rows, machine.id, machineGlyph(machine));
    }
  }
  onManualOrder((section, ids) => {
    const self = readPref<string>(PREF.selfHost, "");
    if (!self || !["threads", "pinned", "settled", "snoozed", "working"].includes(section)) return;
    writePref(storage, recordOrder(replica(self), self, section, ids));
    soon();
  });
  onFoldersSaved((folders, manual) => {
    const self = readPref<string>(PREF.selfHost, "");
    if (!self) return;
    const rows = readPref<FolderRows | null>(storage, null) ?? seedLayouts(self);
    writePref(storage, recordLayout(rows, folders, self, manual));
    soon();
  });
  whenPrimaryWindow(() => {
    useFleet.subscribe((state, before) => {
      if (state.host?.hostId !== before.host?.hostId) soon();
    });
    onMachineLinks(soon);
    onProjectAppearanceChanged(soon);
    window.addEventListener("focus", soon);
    window.addEventListener("storage", (e) => {
      if (e.key === storage) soon();
    });
    setInterval(sync, 15_000);
    soon();
  });
}
