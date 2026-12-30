import type { PermissionRequest } from "../acp/types";
import type { AppState } from "./appState";
import type { InboxItem } from "./inbox";
import { requestsOf } from "./pending";
import { selectThread, toast, useApp } from "./store";
import { isLoaded } from "./thread";
import { splitThreadKey } from "./threadKeys";
import { isTombstoned } from "./threadListGuards";

export interface DecisionNavigation {
  threadId: string;
  requestId?: PermissionRequest["rpcId"];
  origin: {
    threadId: string | null;
    newThreadFolderKey: AppState["newThreadFolderKey"];
    inheritedFolder: AppState["inheritedFolder"];
  };
}

export function reviewRequest(threadId: string, request?: PermissionRequest) {
  const s = useApp.getState();
  if (isTombstoned(threadId)) {
    toast("This thread is no longer available.");
    return;
  }
  const origin = (s.view.kind === "chat" && s.view.decision?.origin) || {
    threadId: s.selectedId,
    newThreadFolderKey: s.newThreadFolderKey,
    inheritedFolder: s.inheritedFolder,
  };
  const thread = s.threads[threadId];
  const head = thread && requestsOf(thread)[0];
  const focused = request?.question && request !== head ? head : (request ?? head);
  selectThread(threadId, { threadId, requestId: focused?.rpcId, origin });
}

export function returnFromDecision({ origin }: DecisionNavigation) {
  const { threadId, ...folder } = origin;
  const id = threadId && !isTombstoned(threadId) ? threadId : null;
  selectThread(id);
  if (!id) useApp.setState(folder);
}

export function availableDecisions(s: AppState, items: readonly InboxItem[]): InboxItem[] {
  return items.filter((item) => {
    const { host } = splitThreadKey(item.threadId);
    return (
      item.kind !== "failed" &&
      (!host || s.connectedHosts.includes(host)) &&
      !isTombstoned(item.threadId) &&
      (item.kind !== "delegate" || !isLoaded(s.threads[item.threadId]))
    );
  });
}
