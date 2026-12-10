import type { PlanEntry } from "../acp/types";
import { V2Method } from "../acp/v2";
import { connectionForThread, errorText, toast, updateThread, useApp } from "./store";
import { splitThreadKey } from "./threadKeys";

/** The to-dos as text, for the clipboard: `- [x] done`, `- [!] blocked`, `- [ ] to do`. */
export function todosText(entries: readonly PlanEntry[]): string {
  return entries
    .map((e) => `- [${e.status === "completed" ? "x" : e.status === "blocked" ? "!" : " "}] ${e.content}`)
    .join("\n");
}

/** The list with one step ticked off, or put back to do when it was done. */
export function toggled(entries: readonly PlanEntry[], index: number): PlanEntry[] {
  return entries.map((entry, i) =>
    i === index
      ? {
          ...entry,
          status: entry.status === "completed" ? "pending" : "completed",
          blockedReason: undefined,
        }
      : entry,
  );
}

/** Replace a thread's to-dos: drawn at once, and put back with a notice when the engine refuses. */
export async function setTodos(id: string, entries: PlanEntry[]) {
  const before = useApp.getState().threads[id]?.plan;
  if (!before) return;
  updateThread(id, (t) => ({ ...t, plan: entries }));
  try {
    const conn = connectionForThread(id);
    if (!conn) throw new Error("That computer is not connected.");
    await conn.request(
      V2Method.sessionTodos,
      {
        session_id: splitThreadKey(id).id,
        todos: entries.map(({ content, status, priority, blockedReason }) => ({
          content,
          status,
          priority: priority ?? "medium",
          ...(blockedReason && { blocked_reason: blockedReason }),
        })),
      },
      10_000,
    );
  } catch (error) {
    updateThread(id, (t) => (t.plan === entries ? { ...t, plan: before } : t));
    toast(`Could not change the to-dos: ${errorText(error)}`, "error");
  }
}
