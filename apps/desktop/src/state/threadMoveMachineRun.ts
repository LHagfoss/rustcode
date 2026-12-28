import { bool, type JsonObject, num, obj, RpcError, str } from "../acp/jsonrpc";
import { Method, projectName, type SessionSummary } from "../acp/types";
import { forgetTranscript } from "./machineCache";
import { rememberMachineOrigin } from "./machineOrigins";
import { forgetThreadOutbox } from "./machineOutbox";
import { useMachines } from "./machines";
import {
  type AppState,
  errorText,
  HOME_FOLDER,
  harnessesOn,
  keepUnlisted,
  loadMachineHarnesses,
  openThread,
  refreshSessions,
  STORAGE,
  saveDrafts,
  selectThread,
  store,
  toast,
  tombstoneThread,
  untombstoneThread,
  useApp,
} from "./store";
import { moveFolderMember } from "./threadFolders";
import { LOCAL_HOST, threadKey } from "./threadKeys";
import type { PreparedMove } from "./threadMoveMachine";
import { resolveTargetHarness, stillShownAfterMove } from "./threadMoveMachine";
import { showThreadsOn } from "./threadVisibility";

const get = () => useApp.getState();
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);

function hostStableId(host: string): string {
  return host || "local";
}

function harnessDisplayName(host: string, harnessId: string): string {
  return harnessesOn(get(), host)?.harnesses.find((h) => h.id === harnessId)?.name ?? harnessId;
}

export async function transferThread({
  id,
  toHost,
  fromHost,
  sessionId,
  thread,
  summary,
  fromName,
  toName,
  fromConn,
  toConn,
  fromCwd,
  dest,
}: PreparedMove): Promise<string | null> {
  const targetSnapshot = toHost ? await loadMachineHarnesses(toHost, { report: false }) : get().harnesses;

  const currentModel = thread?.configOptions.find((o) => o.id === "model")?.current ?? summary?.model;
  const currentEffort = thread?.configOptions.find((o) => o.id === "effort")?.current;
  const harnessPlan = resolveTargetHarness({
    sourceHarness: thread?.harness?.id ?? summary?.harness,
    sourceAccount: thread?.harness?.account ?? summary?.account,
    sourceModel: currentModel,
    sourceEffort: currentEffort,
    targetSnapshot,
    signedOutLogins: get().signedOutLogins,
  });

  const chunks: { offset: number; data: string }[] = [];
  let exportId: string | undefined;
  let offset = 0;
  while (true) {
    let page: JsonObject | undefined;
    try {
      page = obj(
        await fromConn.request(
          Method.sessionExport,
          {
            sessionId,
            offset,
            ...(exportId ? { exportId } : {}),
          },
          30_000,
        ),
      );
    } catch (error) {
      if (error instanceof RpcError && error.isMethodNotFound) {
        toast(`${fromName} needs a newer RustCode to move threads.`, "error");
        return null;
      }
      toast(`Could not read the thread from ${fromName}: ${errorText(error)}`, "error");
      return null;
    }
    const data = str(page?.data) ?? "";
    exportId = str(page?.exportId) ?? exportId;
    chunks.push({ offset, data });
    if (bool(page?.done) === true) break;
    const next = num(page?.nextOffset);
    if (next === undefined || next <= offset) {
      toast(`Could not read the thread from ${fromName}: incomplete transfer.`, "error");
      return null;
    }
    offset = next;
  }

  let uploadId: string | undefined;
  let importResult: JsonObject | undefined;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const done = i === chunks.length - 1;
    const params: JsonObject = {
      offset: chunk.offset,
      data: chunk.data,
      done,
      ...(uploadId ? { uploadId } : {}),
      ...(done
        ? {
            ...(dest.suggestedCwd ? { suggestedCwd: dest.suggestedCwd } : {}),
            ...(dest.cwd ? { cwd: dest.cwd } : {}),
            harness: harnessPlan.harness,
            ...(harnessPlan.account ? { account: harnessPlan.account } : {}),
            ...(harnessPlan.model ? { model: harnessPlan.model } : {}),
            ...(harnessPlan.effort ? { effort: harnessPlan.effort } : {}),
            fromMachineId: hostStableId(fromHost),
            fromMachineName: fromName,
            toMachineId: hostStableId(toHost),
            toMachineName: toName,
          }
        : {}),
    };
    try {
      const answer = obj(await toConn.request(Method.sessionImport, params, 30_000));
      if (!done) {
        uploadId = str(answer?.uploadId) ?? uploadId;
      } else {
        importResult = answer;
      }
    } catch (error) {
      if (error instanceof RpcError && error.isMethodNotFound) {
        toast(`${toName} needs a newer RustCode to move threads.`, "error");
        return null;
      }
      toast(`Could not move the thread to ${toName}: ${errorText(error)}`, "error");
      return null;
    }
  }

  const importedId = str(importResult?.sessionId) || sessionId;
  const importedCwd = str(importResult?.cwd) || dest.suggestedCwd || HOME_FOLDER;
  const importedTitle = str(importResult?.title) ?? summary?.title ?? thread?.title;
  const importedHarness = str(importResult?.harness) ?? harnessPlan.harness;
  const importedAccount = str(importResult?.account);
  const importedModel = str(importResult?.model) ?? harnessPlan.model;
  const harnessChanged = bool(importResult?.harnessChanged) ?? harnessPlan.harnessChanged;
  const resumedNative = bool(importResult?.resumedNative) ?? false;

  const newKey = threadKey(toHost, importedId);
  const wasSelected = get().selectedId === id;
  const wasPeeking = get().peekId === id;

  rememberMachineOrigin(importedId, fromHost, fromCwd);
  rememberMachineOrigin(importedId, toHost, importedCwd);

  untombstoneThread(newKey);

  const newSummary: SessionSummary = {
    id: newKey,
    cwd: importedCwd,
    title: importedTitle,
    updatedAt: Date.now(),
    harness: importedHarness,
    account: importedAccount,
    model: importedModel,
    status: summary?.status,
    pinned: summary?.pinned,
    snoozedUntil: summary?.snoozedUntil,
    ...(toHost ? { host: toHost } : {}),
  };
  keepUnlisted(newSummary);
  moveFolderMember(id, newKey);

  const before = get();
  const drafts = { ...before.drafts };
  if (id in drafts) {
    drafts[newKey] = drafts[id]!;
    delete drafts[id];
  }
  const extras = { ...before.extras };
  if (id in extras) {
    extras[newKey] = extras[id]!;
    delete extras[id];
  }
  const queuedEdits = { ...before.queuedEdits };
  if (id in queuedEdits) {
    queuedEdits[newKey] = queuedEdits[id]!;
    delete queuedEdits[id];
  }
  const pinned = before.pinned.includes(id)
    ? [newKey, ...before.pinned.filter((x) => x !== id && x !== newKey)]
    : before.pinned;
  const autoCompactOff = { ...before.autoCompactOff };
  if (id in autoCompactOff) {
    autoCompactOff[newKey] = autoCompactOff[id]!;
    delete autoCompactOff[id];
  }
  const permissionModes = { ...before.permissionModes };
  if (id in permissionModes) {
    permissionModes[newKey] = permissionModes[id]!;
    delete permissionModes[id];
  }
  const { [id]: oldThread, ...remainingThreads } = before.threads;
  const onScreen = wasSelected ? stillShownAfterMove(oldThread, newKey, importedCwd) : undefined;
  set((curr) => ({
    threads: onScreen ? { ...remainingThreads, [newKey]: onScreen } : remainingThreads,
    drafts,
    extras,
    queuedEdits,
    pinned,
    autoCompactOff,
    permissionModes,
    sessions: [newSummary, ...curr.sessions.filter((x) => x.id !== id && x.id !== newKey)],
    ...(wasSelected ? { selectedId: newKey } : {}),
    ...(wasPeeking ? { peekId: newKey } : {}),
  }));
  saveDrafts();
  store(STORAGE.pinned, JSON.stringify(pinned));
  store(STORAGE.autoCompactOff, JSON.stringify(autoCompactOff));

  if (toHost) {
    useMachines.setState((ms) => {
      const listed = (ms.sessions[toHost] ?? []).filter((x) => x.id !== importedId);
      const rawSummary: SessionSummary = { ...newSummary, id: importedId, host: undefined };
      return {
        sessions: { ...ms.sessions, [toHost]: [rawSummary, ...listed] },
        counts: { ...ms.counts, [toHost]: listed.length + 1 },
      };
    });
    void showThreadsOn([newKey], LOCAL_HOST, true);
  }

  tombstoneThread(id);
  forgetTranscript(id);
  forgetThreadOutbox(id);
  if (fromHost) {
    useMachines.setState((ms) => {
      const listed = ms.sessions[fromHost];
      if (!listed) return {};
      const next = listed.filter((x) => x.id !== sessionId);
      return {
        sessions: { ...ms.sessions, [fromHost]: next },
        counts: { ...ms.counts, [fromHost]: next.length },
      };
    });
  }
  if (wasSelected) {
    selectThread(newKey);
    await openThread(newKey);
  }
  let removeWarning = false;
  try {
    await fromConn.request(Method.sessionRemove, { sessionId }, 15_000);
  } catch {
    removeWarning = true;
  }

  if (fromHost === LOCAL_HOST || toHost === LOCAL_HOST) {
    void refreshSessions({ quiet: true });
  }

  const folder = importedCwd === HOME_FOLDER ? "Home folder" : projectName(importedCwd);
  if (removeWarning) {
    toast(`Moved to ${toName} · ${folder}, but the old copy on ${fromName} could not be removed.`, "info");
  } else if (resumedNative) {
    toast(`Back on ${toName} · ${folder}`, "success");
  } else if (harnessChanged) {
    toast(`Moved to ${toName} · ${folder} (using ${harnessDisplayName(toHost, importedHarness)})`, "success");
  } else {
    toast(`Moved to ${toName} · ${folder}`, "success");
  }
  return newKey;
}
