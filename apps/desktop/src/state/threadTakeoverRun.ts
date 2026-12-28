/** The takeover itself (`state/threadTakeover.ts`), loaded only when the user asks for one. */

import type { JsonObject } from "../acp/jsonrpc";
import { obj, str } from "../acp/jsonrpc";
import { Method, projectName, type SessionSummary } from "../acp/types";
import { type CachedTranscript, forgetTranscript } from "./machineCache";
import { loadMirroredTranscript } from "./machineMirror";
import { forgetThreadOutbox } from "./machineOutbox";
import { type Machine, machineName, selfName, useMachines } from "./machines";
import { registeredProjects } from "./projectBook";
import {
  connectionFor,
  errorText,
  HOME_FOLDER,
  keepUnlisted,
  loadMachineHarnesses,
  openThread,
  selectThread,
  toast,
  tombstoneThread,
  useApp,
} from "./store";
import type { TranscriptItem } from "./thread";
import { splitThreadKey, threadKey } from "./threadKeys";
import { planMachineMoveDestination, rememberMachineOrigin, resolveTargetHarness } from "./threadMoveMachine";
import { isConversation, takeoverCopy } from "./threadTakeover";

/** Raw bytes per import chunk, the same as the engine's own export uses. */
const CHUNK_BYTES = 384 * 1024;

/** One message of the engine's durable history (`rustcode_core::ChatMessage`). */
export interface TakeoverMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: string;
}

/** The conversation in a kept transcript: what was typed and answered, in order. */
export function takeoverHistory(items: readonly TranscriptItem[]): TakeoverMessage[] {
  const history: TakeoverMessage[] = [];
  for (const item of items) {
    if (item.kind !== "user" && item.kind !== "assistant") continue;
    if (!isConversation(item)) continue;
    const content = item.text.trim();
    const timestamp = item.at ? new Date(item.at).toISOString() : "";
    const last = history[history.length - 1];
    if (item.kind === "assistant" && last?.role === "assistant") {
      last.content = `${last.content}\n\n${content}`;
      continue;
    }
    history.push({ role: item.kind, content, timestamp });
  }
  return history;
}

/** The thread bundle `_rustcode/session/import` reads, built from a kept transcript. */
export function takeoverBundle(cached: CachedTranscript, sessionId: string): JsonObject {
  return {
    version: 1,
    sessionId,
    ...(cached.title ? { title: cached.title } : {}),
    ...(cached.cwd && cached.cwd !== HOME_FOLDER ? { cwd: cached.cwd } : {}),
    ...(cached.harness
      ? {
          harness: {
            harness: cached.harness.id,
            ...(cached.harness.account ? { account: cached.harness.account } : {}),
          },
        }
      : {}),
    history: takeoverHistory(cached.items) as unknown as JsonObject[],
  };
}

/** Base64 chunks of `text`'s UTF-8 bytes, each at most `size` raw bytes. */
export function base64Chunks(text: string, size = CHUNK_BYTES): { offset: number; data: string }[] {
  const bytes = new TextEncoder().encode(text);
  const chunks: { offset: number; data: string }[] = [];
  for (let offset = 0; offset < bytes.length || offset === 0; offset += size) {
    const part = bytes.subarray(offset, offset + size);
    let binary = "";
    for (let i = 0; i < part.length; i += 0x8000) {
      binary += String.fromCharCode(...part.subarray(i, i + 0x8000));
    }
    chunks.push({ offset, data: btoa(binary) });
    if (!bytes.length) break;
  }
  return chunks;
}

function hostName(host: string, machines: readonly Machine[]): string {
  if (!host) return selfName();
  const m = machines.find((entry) => entry.id === host);
  return m ? machineName(m) : (useApp.getState().machineNames[host] ?? "That machine");
}

/**
 * Continue a thread whose machine is offline on `toHost`, from this computer's copy. Returns the
 * new thread's key, or null when there is no copy or the destination refused it.
 */
export async function takeOverThread(id: string, toHost: string): Promise<string | null> {
  const { host: fromHost } = splitThreadKey(id);
  if (fromHost === toHost) return null;
  const s = useApp.getState();
  const cached = takeoverCopy(id, s.threads[id]) ?? (await loadMirroredTranscript(id));
  const machines = useMachines.getState().machines;
  const fromName = hostName(fromHost, machines);
  const toName = hostName(toHost, machines);
  if (!cached?.items.some(isConversation)) {
    toast(`This computer has no copy of this thread to continue while ${fromName} is offline.`, "error");
    return null;
  }
  const toConn = connectionFor(toHost);
  if (!toConn) {
    toast(`${toName} is not connected.`, "error");
    return null;
  }

  const newId = crypto.randomUUID();
  const summary = s.sessions.find((x) => x.id === id);
  const targetSnapshot = toHost ? await loadMachineHarnesses(toHost, { report: false }) : s.harnesses;
  const dest = planMachineMoveDestination({
    sessionId: newId,
    fromHost,
    fromCwd: cached.cwd,
    toHost,
    sessions: useApp.getState().sessions,
    localProjects: registeredProjects(),
  });
  const plan = resolveTargetHarness({
    sourceHarness: cached.harness?.id ?? summary?.harness,
    sourceAccount: cached.harness?.account ?? summary?.account,
    sourceModel: summary?.model,
    targetSnapshot,
    signedOutLogins: s.signedOutLogins,
  });

  const chunks = base64Chunks(JSON.stringify(takeoverBundle(cached, newId)));
  let uploadId: string | undefined;
  let result: JsonObject | undefined;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const done = i === chunks.length - 1;
    try {
      const answer = obj(
        await toConn.request(
          Method.sessionImport,
          {
            offset: chunk.offset,
            data: chunk.data,
            done,
            ...(uploadId ? { uploadId } : {}),
            ...(done
              ? {
                  ...(dest.suggestedCwd ? { suggestedCwd: dest.suggestedCwd } : {}),
                  harness: plan.harness,
                  ...(plan.account ? { account: plan.account } : {}),
                  ...(plan.model ? { model: plan.model } : {}),
                  fromMachineId: fromHost || "local",
                  fromMachineName: fromName,
                  toMachineId: toHost || "local",
                  toMachineName: toName,
                }
              : {}),
          },
          30_000,
        ),
      );
      if (done) result = answer;
      else uploadId = str(answer?.uploadId) ?? uploadId;
    } catch (error) {
      toast(`Could not continue the thread on ${toName}: ${errorText(error)}`, "error");
      return null;
    }
  }

  const importedId = str(result?.sessionId) || newId;
  const cwd = str(result?.cwd) || dest.suggestedCwd || HOME_FOLDER;
  const newKey = threadKey(toHost, importedId);
  rememberMachineOrigin(importedId, toHost, cwd);
  const row: SessionSummary = {
    id: newKey,
    cwd,
    title: str(result?.title) ?? cached.title,
    updatedAt: Date.now(),
    harness: str(result?.harness) ?? plan.harness,
    account: str(result?.account),
    model: str(result?.model) ?? plan.model,
    ...(toHost ? { host: toHost } : {}),
  };
  keepUnlisted(row);
  useApp.setState((curr) => ({ sessions: [row, ...curr.sessions.filter((x) => x.id !== newKey)] }));
  if (toHost) {
    useMachines.setState((ms) => {
      const listed = (ms.sessions[toHost] ?? []).filter((x) => x.id !== importedId);
      return {
        sessions: { ...ms.sessions, [toHost]: [{ ...row, id: importedId, host: undefined }, ...listed] },
        counts: { ...ms.counts, [toHost]: listed.length + 1 },
      };
    });
  }
  selectThread(newKey);
  await openThread(newKey);
  const folder = cwd === HOME_FOLDER ? "Home folder" : projectName(cwd);
  toast(`Continued on ${toName} · ${folder}. The original stays on ${fromName}.`, "success");
  return newKey;
}

/**
 * Delete a thread on the paired machine it runs on, for good, and drop what this computer kept of
 * it. Returns whether the machine confirmed.
 */
export async function deleteRemoteThread(id: string): Promise<boolean> {
  const { host, id: sessionId } = splitThreadKey(id);
  const conn = host ? connectionFor(host) : null;
  if (!conn) {
    toast(`${hostName(host, useMachines.getState().machines)} is not connected.`, "error");
    return false;
  }
  try {
    await conn.request(Method.sessionRemove, { sessionId }, 15_000);
  } catch (error) {
    toast(`Could not delete the thread: ${errorText(error)}`, "error");
    return false;
  }
  tombstoneThread(id);
  forgetTranscript(id);
  forgetThreadOutbox(id);
  const { [id]: _gone, ...threads } = useApp.getState().threads;
  useApp.setState((curr) => ({
    threads,
    sessions: curr.sessions.filter((x) => x.id !== id),
    ...(curr.selectedId === id ? { selectedId: null } : {}),
  }));
  useMachines.setState((ms) => {
    const listed = ms.sessions[host];
    if (!listed) return {};
    const next = listed.filter((x) => x.id !== sessionId);
    return { sessions: { ...ms.sessions, [host]: next }, counts: { ...ms.counts, [host]: next.length } };
  });
  return true;
}
