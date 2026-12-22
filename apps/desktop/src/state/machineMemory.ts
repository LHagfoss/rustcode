/**
 * Where RustCode's memory goes on this computer, for Settings › Diagnostics › Memory: the engine's
 * `_rustcode/machine/memory` (`engine/src/acp/machine_memory.rs`) with what the shell reads of the
 * app's own processes, asked every few seconds while the page is open.
 */

import { useEffect, useState } from "react";
import { type Json, num, obj, RpcError, str } from "../acp/jsonrpc";
import type { SessionSummary } from "../acp/types";
import { STATUS_LABEL, type ThreadStatus } from "../acp/v2";
import { type AppMemory, appMemory } from "../lib/native";
import { requestOn } from "./hostMachines";
import { errorText } from "./store";

const METHOD = "_rustcode/machine/memory";
const POLL_MS = 5000;
const TIMEOUT_MS = 8000;
const METHOD_NOT_FOUND = -32601;

export interface NamedProcesses {
  name: string;
  count: number;
  bytes: number;
}

export interface ProcessTree {
  bytes: number;
  processes: NamedProcesses[];
}

export interface HarnessMemory extends ProcessTree {
  pid: number;
  harness: string;
  /** The thread it runs; null for one no thread has claimed. */
  thread: string | null;
}

export interface EngineMemory {
  engineBytes: number;
  harnesses: HarnessMemory[];
  other: ProcessTree;
}

export interface MemoryState {
  engine: EngineMemory | null;
  app: AppMemory | null;
  error: string | null;
}

function parseTree(value: Json | undefined): ProcessTree {
  const o = obj(value);
  const processes = (Array.isArray(o?.processes) ? o.processes : []).flatMap((item) => {
    const p = obj(item);
    const name = str(p?.name);
    return p && name ? [{ name, count: num(p.count) ?? 1, bytes: num(p.bytes) ?? 0 }] : [];
  });
  return { bytes: num(o?.bytes) ?? 0, processes };
}

/** The engine's answer, or null when it is not one. */
export function parseEngineMemory(value: Json | undefined): EngineMemory | null {
  const o = obj(value);
  const engineBytes = num(o?.engineBytes);
  if (!o || engineBytes === undefined) return null;
  const harnesses = (Array.isArray(o.harnesses) ? o.harnesses : []).flatMap((item) => {
    const h = obj(item);
    const pid = num(h?.pid);
    const harness = str(h?.harness);
    if (!h || pid === undefined || !harness) return [];
    return [{ pid, harness, thread: str(h.thread) ?? null, ...parseTree(item) }];
  });
  return { engineBytes, harnesses, other: parseTree(o.other) };
}

/** RustCode's own memory and that of the harnesses it runs. */
export function memoryTotals({ engine, app }: Pick<MemoryState, "engine" | "app">): {
  own: number;
  harnesses: number;
} {
  return {
    own: (app?.appBytes ?? 0) + (app?.webviewBytes ?? 0) + (engine?.engineBytes ?? 0),
    harnesses: (engine?.harnesses ?? []).reduce((sum, harness) => sum + harness.bytes, 0),
  };
}

/** A tree's largest processes in one line: `claude, node ×3, npm ×3 and 2 more`. */
export function describeProcesses(processes: NamedProcesses[], limit = 4): string {
  const shown = processes.slice(0, limit).map((p) => (p.count > 1 ? `${p.name} ×${p.count}` : p.name));
  const rest = processes.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ");
}

function memoryErrorText(error: unknown): string {
  if (error instanceof RpcError && error.code === METHOD_NOT_FOUND) {
    return "The running server is too old to report memory. Update or restart it.";
  }
  return errorText(error);
}

/** This computer's memory, read every few seconds while the caller is mounted. */
export function useMachineMemory(): MemoryState {
  const [state, setState] = useState<MemoryState>({ engine: null, app: null, error: null });
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const [answer, app] = await Promise.all([
        requestOn("", METHOD, {}, TIMEOUT_MS).then(
          (value) => ({ engine: parseEngineMemory(value), error: str(obj(value)?.error) ?? null }),
          (error: unknown) => ({ engine: null, error: memoryErrorText(error) }),
        ),
        appMemory(),
      ]);
      if (!live) return;
      setState({ ...answer, app });
      timer = setTimeout(() => void read(), POLL_MS);
    };
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);
  return state;
}

export function harnessOwner(
  harness: HarnessMemory,
  session: SessionSummary | undefined,
  live?: ThreadStatus,
) {
  if (!harness.thread) return { label: "No thread assigned" };
  if (
    !session ||
    session.host ||
    session.id !== harness.thread ||
    (session.harness && session.harness !== harness.harness)
  ) {
    return { label: "Thread unavailable" };
  }
  const busy = [live, session.execution, session.status].find(
    (state) => state === "running" || state === "needs_input" || state === "stalled",
  );
  const label = busy
    ? STATUS_LABEL[busy]
    : session.execution === "idle" || session.status === "idle"
      ? "Idle"
      : "Activity unknown";
  return { label, id: session.id, title: session.title?.trim() || session.id };
}
