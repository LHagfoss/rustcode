import { memo, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { OutsideLevel, OutsidePending, OutsideSignIn } from "../acp/outside";
import type { RemoteConnectRequest } from "../acp/remote";
import { connectPollMs, endedMessage, promptedRequests, settleCode } from "./connectRequests";
import { forgetOutside, OUTSIDE_POLL_MS, refreshOutside, useOutside } from "./outside";
import { closeConnectCode, refreshRemote } from "./remoteAccess";
import { useScopeMachines } from "./settingsScope";
import { toast, useApp } from "./store";
import { LOCAL_HOST } from "./threadKeys";

export type ConnectionRequest = { key: string; client: string; machine: string } & (
  | { kind: "pairing"; request: RemoteConnectRequest; expiresAt: number }
  | { kind: "signIn"; host: string; signIn: OutsideSignIn; levels: OutsideLevel[]; expiresAt: number }
  | { kind: "call"; host: string; item: OutsidePending }
);

export function orderRequests<T extends { key: string }>(previous: string[], current: T[]): T[] {
  const remaining = new Map(current.map((request) => [request.key, request]));
  const ordered: T[] = [];
  for (const key of previous) {
    const request = remaining.get(key);
    if (!request) continue;
    ordered.push(request);
    remaining.delete(key);
  }
  return ordered.concat([...remaining.values()]);
}

function useConnectionQueue() {
  const engine = useApp((s) => s.engine.phase);
  const remote = useApp((s) => s.remote);
  const code = useApp((s) => s.connectCode);
  const settings = useApp((s) => s.settings);
  const machines = useScopeMachines();
  const outside = useOutside((s) => s.byHost);
  const outsideReadAt = useOutside((s) => s.readAt);
  const remoteReadAt = useMemo(() => (remote ? Date.now() : 0), [remote]);
  const [order, setOrder] = useState<string[]>([]);
  const [, tick] = useState(0);
  const now = Date.now();

  useEffect(() => {
    if (engine !== "ready") return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const read = await refreshRemote();
      if (!stopped) timer = setTimeout(poll, connectPollMs(read ?? useApp.getState().remote));
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [engine]);

  const online = new Map(
    machines.filter((machine) => machine.online).map((machine) => [machine.host, machine.name]),
  );
  const hosts = [...online.keys()].join("\u0000");
  const waiting = Object.values(outside).some((status) => status.pending.length || status.signIns.length);

  useEffect(() => {
    if (engine !== "ready") return;
    const list = hosts.split("\u0000");
    for (const host of Object.keys(useOutside.getState().byHost)) {
      if (!list.includes(host)) forgetOutside(host);
    }
    const poll = () => {
      for (const host of list) void refreshOutside(host);
    };
    poll();
    const timer = setInterval(poll, waiting ? OUTSIDE_POLL_MS : 30_000);
    return () => clearInterval(timer);
  }, [engine, hosts, waiting]);

  const current: ConnectionRequest[] = promptedRequests(remote).map((request) => ({
    kind: "pairing",
    key: `pairing/${remote?.gateway?.instanceId ?? ""}/${request.id}`,
    client: request.deviceName,
    machine: "This computer",
    request,
    expiresAt: remoteReadAt + request.expiresInSecs * 1000,
  }));
  for (const [host, status] of Object.entries(outside)) {
    if (!online.has(host)) continue;
    const machine = host === LOCAL_HOST ? "This computer" : (online.get(host) ?? status.machineName ?? host);
    for (const signIn of status.signIns) {
      current.push({
        kind: "signIn",
        key: `signIn/${host}/${signIn.id}`,
        client: signIn.clientName,
        machine,
        host,
        signIn,
        levels: status.levels,
        expiresAt: (outsideReadAt[host] ?? now) + signIn.expiresIn * 1000,
      });
    }
    for (const item of status.pending) {
      current.push({
        kind: "call",
        key: `call/${host}/${item.id}`,
        client: item.clientName,
        machine,
        host,
        item,
      });
    }
  }

  const requests = orderRequests(
    order,
    current.filter((request) => request.kind === "call" || request.expiresAt > now),
  );
  if (requests.length !== order.length || requests.some((request, index) => request.key !== order[index])) {
    setOrder(requests.map((request) => request.key));
  }
  const visible = requests.filter((request) => request.kind === "pairing" || settings !== "outside");
  const settlement = code ? settleCode(code, remote, now) : null;
  const codeState = settlement?.kind;
  const showing = requests.length > 0 || codeState === "open";
  useEffect(() => {
    if (!showing) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [showing]);

  useEffect(() => {
    if (!code) return;
    const settled = settleCode(code, remote, now);
    if (settled.kind === "open") return;
    closeConnectCode();
    if (settled.kind === "paired") toast(`${settled.deviceName} is paired.`, "success");
    else toast(endedMessage(settled.end, settled.deviceName), "info");
  }, [code, remote, now]);

  return { requests: visible, code: codeState === "open" ? code : null, now };
}

export type ConnectionQueue = ReturnType<typeof useConnectionQueue>;

function ConnectionQueueController({ publish }: { publish: (queue: ConnectionQueue) => void }) {
  const queue = useConnectionQueue();
  useLayoutEffect(() => publish(queue), [publish, queue]);
  return null;
}

export default memo(ConnectionQueueController);
