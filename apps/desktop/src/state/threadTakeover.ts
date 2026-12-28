/**
 * Taking over a thread whose machine is offline: the conversation this computer last saw of it
 * (`state/machineCache.ts`) becomes a new thread on a connected machine, so the user keeps
 * chatting. The original stays where it is; it cannot be read or removed while its machine is
 * away, and it may have moved on there. The copy gets an id of its own so a later move of the
 * original never overwrites it.
 */

import { type CachedTranscript, loadTranscript } from "./machineCache";
import { useMachines } from "./machines";
import { connectionFor, useApp } from "./store";
import type { ThreadState, TranscriptItem } from "./thread";
import { splitThreadKey } from "./threadKeys";
import { moveThreadToMachine } from "./threadMoveMachine";

/** The copy of a thread this computer kept, from storage or the store's open copy. */
export function takeoverCopy(id: string, thread?: ThreadState): CachedTranscript | null {
  if (thread?.items.some(isConversation)) {
    return {
      key: id,
      cwd: thread.cwd,
      title: thread.title,
      harness: thread.harness,
      items: thread.items,
      savedAt: Date.now(),
    };
  }
  const kept = loadTranscript(id);
  return kept?.items.some(isConversation) ? kept : null;
}

export function isConversation(item: TranscriptItem): boolean {
  return (
    (item.kind === "assistant" ||
      (item.kind === "user" && !item.wake && !item.continued && !item.steering)) &&
    !!item.text.trim()
  );
}

/** Whether a thread on an offline machine can be taken over from this computer's copy. */
export function canTakeOver(id: string): boolean {
  const { host } = splitThreadKey(id);
  if (!host) return false;
  return (
    !!useMachines.getState().diskCopies[host]?.has(id) || !!takeoverCopy(id, useApp.getState().threads[id])
  );
}

/**
 * Move a thread to `toHost`, or take it over from this computer's copy when its own machine is
 * offline: the one entry point the machine pickers use.
 */
export function moveOrTakeOver(id: string, toHost: string, continueCopy = false): Promise<string | null> {
  const { host } = splitThreadKey(id);
  if (host && (continueCopy || !connectionFor(host)))
    return import("./threadTakeoverRun").then((run) => run.takeOverThread(id, toHost));
  return moveThreadToMachine(id, toHost);
}
