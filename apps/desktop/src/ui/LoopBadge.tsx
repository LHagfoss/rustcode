// The Loop badge on a sidebar row (issue 3937): the thread a loop's run started, or the one thread a
// loop sends every run to. What belongs to which loop comes from the loops list (state/loops.ts).

import { useEffect } from "react";
import { runThreadKey } from "../state/fleetLoops";
import { refreshLoopThreads, useLoopThreads } from "../state/loops";
import { selfName, useLocalIdentity, useMachines } from "../state/machines";
import { useApp } from "../state/store";
import { Repeat } from "./icons";
import { LinkBadge } from "./Links";
import { Tooltip } from "./primitives";

/** How often the sidebar rereads the loops for its badges; the Loops page updates them on its own. */
const REFRESH_MS = 5 * 60_000;

export function LoopBadge({ threadId }: { threadId: string }) {
  const loop = useLoopThreads((s) => s.byThread[threadId]);
  if (!loop) return null;
  return (
    <Tooltip label={`Run by loop “${loop}”`}>
      <Repeat size={12} className="shrink-0 text-fg-faint" aria-label={`Run by loop “${loop}”`} />
    </Tooltip>
  );
}

/** Read the loops once the engine's list is in, whenever paired machines connect, and every few minutes. */
export function useLoopBadges(ready: boolean): void {
  const connectedKey = useApp((s) => s.connectedHosts.join(","));
  const machines = useMachines((s) => s.machines);
  const local = useLocalIdentity();
  const localName = local.displayName ?? selfName();
  useEffect(() => {
    if (!ready) return;
    const remoteHosts = connectedKey ? connectedKey.split(",") : [];
    const resolve = (loop: { host: string }, run: { machine?: string; threadId?: string }) =>
      runThreadKey(loop, run, machines, localName);
    void refreshLoopThreads(resolve, remoteHosts);
    const timer = setInterval(() => void refreshLoopThreads(resolve, remoteHosts), REFRESH_MS);
    return () => clearInterval(timer);
  }, [ready, connectedKey, machines, localName]);
}

/** A sidebar row's badges before its title: working for another thread, and run by a loop. */
export function RowBadges({ threadId, nested }: { threadId: string; nested?: boolean }) {
  return (
    <>
      {!nested && <LinkBadge threadId={threadId} />}
      <LoopBadge threadId={threadId} />
    </>
  );
}
