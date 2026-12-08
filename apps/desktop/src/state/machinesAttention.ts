import type { Machine } from "./machineTypes";

/** The stored ids of machines whose warning the user has already seen on the Machines page. */
export const SEEN_ATTENTION_PREF = "rustcode.sidebar.machinesSeenAttention";

/** A machine that is neither connected nor stopped on purpose: the sidebar flags it. */
export function needsAttention(machine: Pick<Machine, "state">): boolean {
  return machine.state !== "connected" && machine.state !== "stopped";
}

/**
 * The seen ids after this render: a machine that recovered is forgotten, so its next drop warns
 * again, and viewing the Machines page marks every machine that needs attention as seen. A seen id
 * missing from the list stays, so a list still loading at launch does not bring the warning back.
 */
export function nextSeenAttention(
  machines: readonly Pick<Machine, "id" | "state">[],
  seen: readonly string[],
  viewing: boolean,
): string[] {
  const recovered = new Set(machines.filter((m) => !needsAttention(m)).map((m) => m.id));
  const kept = seen.filter((id) => !recovered.has(id));
  if (!viewing) return kept;
  const fresh = machines.filter((m) => needsAttention(m) && !kept.includes(m.id)).map((m) => m.id);
  return [...kept, ...fresh];
}

/** Whether a machine needs attention that the user has not seen yet. */
export function hasUnseenAttention(
  machines: readonly Pick<Machine, "id" | "state">[],
  seen: readonly string[],
): boolean {
  return machines.some((m) => needsAttention(m) && !seen.includes(m.id));
}

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}
