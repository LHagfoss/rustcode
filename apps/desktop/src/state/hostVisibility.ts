import type { JsonObject } from "../acp/jsonrpc";
import { permitted, ruleThread } from "./host";
import { resolveMachine } from "./hostMachines";
import { failure, failureJson, isFailure, type RuleThread } from "./orchestration";
import { useApp } from "./store";
import { splitThreadKey, threadKey } from "./threadKeys";
import { showThreadsOn } from "./threadVisibility";

/**
 * `organize_threads` with `show_on` or `hide_on`: which threads one computer's sidebar lists. It
 * changes no thread, so it reaches every project and machine once the user allows it.
 */
export async function organizeVisibility(
  caller: RuleThread,
  call: { targets: readonly string[]; on: string; shown: boolean },
): Promise<JsonObject> {
  const machine = resolveMachine(call.on);
  if (isFailure(machine)) return failureJson(machine);
  const callerHost = splitThreadKey(caller.id).host;
  const found: RuleThread[] = [];
  const skipped: JsonObject[] = [];
  for (const id of call.targets) {
    const state = useApp.getState();
    const target = ruleThread(state, id) ?? ruleThread(state, threadKey(callerHost, id));
    if (target) found.push(target);
    else skipped.push({ session_id: id, reason: "no thread has that id; use list_sessions" });
  }
  if (!found.length) return failureJson(failure("not_found", "no thread of that list exists"));
  const names = found.map((target) => `“${target.title}”`).join(", ");
  const ids = found.map((target) => target.id);
  const no = await permitted(caller, `show:${call.shown}:${machine.id}:${[...ids].sort().join(",")}`, {
    kind: "organize",
    caller: caller.id,
    callerTitle: caller.title,
    target: names,
    detail: `It would ${call.shown ? "show" : "hide"} ${names} in the sidebar on ${machine.name}.`,
  });
  if (no) return failureJson(no);
  const failed = new Map(
    (await showThreadsOn(ids, machine.host, call.shown)).map(({ id, reason }) => [id, reason]),
  );
  const changed = found.filter((target) => !failed.has(target.id));
  for (const [id, reason] of failed) skipped.push({ session_id: id, reason });
  return {
    changed: changed.length,
    [call.shown ? "shown_on" : "hidden_on"]: machine.name,
    threads: changed.map((target) => ({ session_id: target.id, title: target.title })),
    ...(skipped.length ? { skipped } : {}),
  };
}
