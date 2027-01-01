import type { Folder } from "./threadFolders";
import { splitThreadKey, threadKey } from "./threadKeys";

type Row = {
  stamp: string;
  rank: number;
  label?: string;
  repository?: string;
  folder?: string;
  loose?: boolean;
  ids?: string[];
};
export type FolderRows = Record<string, Row>;

export function mergeRows(current: FolderRows, incoming: FolderRows): FolderRows {
  let next = current;
  for (const [key, row] of Object.entries(incoming)) {
    const old = current[key];
    if (old && old.stamp >= row.stamp) continue;
    if (next === current) next = { ...current };
    next[key] = row;
  }
  return next;
}

function sharedKey(id: string, self: string) {
  return id.includes("/") ? id : threadKey(self, id);
}

export function localKey(key: string, self: string) {
  const { host, id } = splitThreadKey(key);
  return host === self ? id : key;
}

function positions(keys: string[], previous: (key: string) => number | undefined) {
  const ranks = new Map<string, number>();
  let last: number | undefined;
  for (const [index, key] of keys.entries()) {
    const rank = previous(key);
    if (rank !== undefined && (last === undefined || last < rank)) {
      ranks.set(key, rank);
      last = rank;
      continue;
    }
    const after = previous(keys[index + 1] ?? "");
    const candidate: number =
      after !== undefined && (last === undefined || last < after)
        ? last === undefined
          ? after - 1024
          : Math.floor((last + after) / 2)
        : (last ?? -1024) + 1024;
    if (!Number.isSafeInteger(candidate) || (last !== undefined && candidate <= last)) {
      return new Map(keys.map((id, i) => [id, i * 1024]));
    }
    ranks.set(key, candidate);
    last = candidate;
  }
  return ranks;
}

function nextStamp(rows: FolderRows, initial = false) {
  const clock = Object.values(rows).reduce(
    (n, r) => Math.max(n, Number(r.stamp.slice(0, 14)) + 1),
    initial ? 0 : Date.now(),
  );
  return String(clock).padStart(14, "0") + crypto.randomUUID();
}

export function recordOrder(rows: FolderRows, self: string, section: string, ids: string[]): FolderRows {
  return {
    ...rows,
    [`order:${section}`]: { stamp: nextStamp(rows), rank: 0, ids: ids.map((id) => sharedKey(id, self)) },
  };
}

export function recordFolders(
  rows: FolderRows,
  folders: Folder[],
  self: string,
  initial = false,
): FolderRows {
  const stamp = nextStamp(rows, initial);
  const next: FolderRows = {};
  const ranks = positions(
    folders.filter((f) => f.key !== "unassigned").map((f) => f.key),
    (key) => rows[key]?.rank,
  );
  for (const f of folders) {
    if (f.key !== "unassigned") {
      const old = rows[f.key];
      const rank = ranks.get(f.key)!;
      const repository = f.repositoryName;
      next[f.key] =
        old?.label === f.label && old.rank === rank && old.repository === repository
          ? old
          : { stamp, rank, label: f.label, repository };
    }
    const loose = new Set(f.looseIds);
    const members = [...new Set([...f.ids, ...loose])].map((id) => sharedKey(id, self));
    const order = positions(members, (key) => {
      const row = rows[key];
      return row?.folder === f.key ? row.rank : undefined;
    });
    for (const [key, rank] of order) {
      const old = rows[key];
      const keptLoose = loose.has(localKey(key, self));
      next[key] =
        old?.folder === f.key && old.rank === rank && !!old.loose === keptLoose
          ? old
          : { stamp, rank, folder: f.key, loose: keptLoose || undefined };
    }
  }
  for (const [key, old] of Object.entries(rows)) {
    if (!next[key]) next[key] = old.label || old.folder ? { stamp, rank: 0 } : old;
  }
  return next;
}

export function projectFolders(rows: FolderRows, local: Folder[], self: string): Folder[] {
  const ordered = Object.entries(rows).sort(([a, x], [b, y]) => x.rank - y.rank || (a < b ? -1 : 1));
  const byKey = new Map<string, Folder>();
  const names = new Set<string>();
  const previous = new Map(local.map((f) => [f.key, f]));
  for (const [key, row] of ordered) {
    if (!row.label) continue;
    let label = row.label;
    for (let i = 2; names.has(label.toLowerCase()); i++) {
      const suffix = ` (${i})`;
      label = row.label.slice(0, 80 - suffix.length) + suffix;
    }
    names.add(label.toLowerCase());
    const { defaultCwd, shelf } = previous.get(key) ?? {};
    const folder: Folder = { key, label, defaultCwd, repositoryName: row.repository, ids: [] };
    if (shelf) {
      folder.shelf = {
        ...shelf,
        ids: shelf.ids.filter((id) => {
          const placement = rows[sharedKey(id, self)];
          return !placement || placement.folder === key;
        }),
      };
    }
    byKey.set(key, folder);
  }
  const loose: Folder = { key: "unassigned", label: "Unassigned", ids: [], looseIds: [] };
  byKey.set(loose.key, loose);
  for (const [key, row] of ordered) {
    if (!row.folder) continue;
    const target = byKey.get(row.folder);
    if (!target) continue;
    const id = localKey(key, self);
    target.ids.push(id);
    if (row.loose) loose.looseIds!.push(id);
  }
  return [...byKey.values()];
}

export function layoutRows(rows: FolderRows, manual: boolean): FolderRows {
  return Object.fromEntries(
    Object.entries(rows)
      .filter(([key]) => key.startsWith("group:") === manual)
      .map(([key, row]) => [manual ? key.slice(6) : key, row]),
  );
}

export function groupRows(rows: FolderRows): FolderRows {
  return Object.fromEntries(Object.entries(rows).map(([key, row]) => [`group:${key}`, row]));
}

export function recordLayout(
  rows: FolderRows,
  folders: Folder[],
  self: string,
  manual: boolean,
  initial = false,
): FolderRows {
  const updated = recordFolders(layoutRows(rows, manual), folders, self, initial);
  return { ...rows, ...(manual ? groupRows(updated) : updated) };
}
