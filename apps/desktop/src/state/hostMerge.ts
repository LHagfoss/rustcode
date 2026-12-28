import type { Json, JsonObject } from "../acp/jsonrpc";
import { parseMergeOutcome, parsePullError } from "../acp/rustcode";
import { Method } from "../acp/types";
import {
  type Droppable,
  deliver,
  droppedFailure,
  manageTarget,
  mergeResultNotice,
  permitted,
  requestOn,
  setBook,
} from "./host";
import { delegatePull, pullByNumber, pullFailure } from "./hostSchedule";
import {
  failure,
  failureJson,
  isFailure,
  noteLinkEvent,
  type parseCall,
  projectOf,
  type RuleThread,
} from "./orchestration";
import { errorText } from "./store";
import { splitThreadKey } from "./threadKeys";

const watching = new Set<string>();

export async function mergeTracked(
  caller: RuleThread,
  call: Extract<ReturnType<typeof parseCall>, { tool: "merge_when_green" }>,
  tracked: Droppable | undefined,
): Promise<JsonObject> {
  const target = call.number ? caller : manageTarget(caller, call.target);
  if (isFailure(target)) return failureJson(target);
  if (caller.worktree?.workflow === "full-stop" || target.worktree?.workflow === "full-stop")
    return failureJson(failure("not_allowed", "Full Stop leaves merging to the user."));
  let state = await delegatePull(target);
  if (tracked?.dropped) return failureJson(droppedFailure());
  if (call.number && !state.note && state.pull?.number !== call.number) {
    state = await pullByNumber(target, call.number);
    if (tracked?.dropped) return failureJson(droppedFailure());
  }
  if (state.error) return failureJson(state.error);
  if (state.note) return failureJson(failure("not_found", state.note));
  const pull = state.pull;
  if (!pull) {
    return failureJson(
      call.number
        ? failure("not_found", `pull request #${call.number} was not found in this repository`)
        : failure(
            "not_found",
            `“${target.title}” has no pull request on ${state.branch ?? "its branch"} yet`,
          ),
    );
  }
  if (pull.merged) {
    return {
      session_id: target.id,
      number: pull.number,
      merged: true,
      state: "merged",
      ...(pull.url ? { url: pull.url } : {}),
    };
  }
  const key = JSON.stringify([caller.id, pull.url ?? projectOf(target), pull.number]);
  const watchingResult = {
    number: pull.number,
    state: "watching",
    detail: "Merge approved and handed to RustCode. End the turn; the result will wake this thread.",
  };
  if (call.number && watching.has(key)) return watchingResult;
  const no = await permitted(
    caller,
    `merge:${target.id}:${pull.number}`,
    {
      kind: "merge",
      caller: caller.id,
      callerTitle: caller.title,
      target: target.title,
      detail: `It would wait for the checks of pull request #${pull.number}${pull.title ? ` “${pull.title}”` : ""}${state.branch ? ` on ${state.branch}` : ""} and squash-merge it once every one passes, then delete its branch. A failing check stops it and reports the names.`,
    },
    tracked,
  );
  if (no) return failureJson(no);
  if (tracked?.dropped) return failureJson(droppedFailure());
  const finishMerge = async (): Promise<JsonObject> => {
    const mergeId = call.number ? undefined : call.callId;
    const host = splitThreadKey(target.id).host;
    const stopMerge = () => {
      if (mergeId) void requestOn(host, Method.pullMergeCancel, { mergeId }, 10_000).catch(() => {});
    };
    if (tracked) tracked.onDrop.add(stopMerge);
    let result: Json;
    try {
      result = await requestOn(
        host,
        Method.pullMerge,
        {
          cwd: projectOf(target),
          number: pull.number,
          ...(state.branch ? { branch: state.branch } : {}),
          timeoutMs: call.timeoutMs,
          ...(mergeId ? { mergeId } : {}),
          sessionId: splitThreadKey(caller.id).host === host ? splitThreadKey(caller.id).id : caller.id,
        },
        call.timeoutMs + 120_000,
      );
    } catch (error) {
      stopMerge();
      return failureJson(failure("failed", `the merge did not answer: ${errorText(error)}`));
    } finally {
      tracked?.onDrop.delete(stopMerge);
    }
    const error = parsePullError(result);
    if (error) return failureJson(pullFailure(error));
    const outcome = parseMergeOutcome(result);
    if (!outcome) return failureJson(failure("failed", "the engine answered without a merge result"));
    if (outcome.merged) {
      setBook((b) => noteLinkEvent(b, caller.id, target.id, "merged"));
    }
    return {
      session_id: target.id,
      number: outcome.number,
      state: outcome.state,
      merged: outcome.merged,
      ...(outcome.url ? { url: outcome.url } : {}),
      ...(outcome.failing.length ? { failing: outcome.failing } : {}),
      waited_secs: outcome.waitedSecs,
      detail: outcome.message,
      ...(outcome.announced ? { announced: true } : {}),
    };
  };
  if (call.number) {
    if (watching.has(key)) return watchingResult;
    watching.add(key);
    void finishMerge()
      .finally(() => watching.delete(key))
      .then((result) => {
        if (result.announced !== true) deliver(caller.id, mergeResultNotice(pull.number, result), "", "");
      });
    return watchingResult;
  }
  return finishMerge();
}
