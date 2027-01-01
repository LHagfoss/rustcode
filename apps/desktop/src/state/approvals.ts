// Approvals: answering a thread's permission requests, questions and secrets, the hour-long grants
// the engine keeps, and the access mode each thread runs with. Split out of state/store.ts; the
// state these write (`permissionModes`, `projectPermissionModes`, `grants`, `resolvedApprovals`)
// still lives in the app store.

import { type AcpConnection, type JsonObject, obj, str } from "../acp/jsonrpc";
import {
  isAllow,
  Method,
  type PermissionOption,
  type PermissionRequest,
  parsePermissionRequest,
  permissionCancelled,
  permissionSelected,
} from "../acp/types";
import { approvalSubject, bulkApprovalOption, optionScope, resolvedLine } from "../lib/approval";
import { type QuestionChoice, shapeQuestionAnswer } from "../lib/questionAnswer";
import { syncAccess } from "./accessSync";
import { runRequestedCompaction, scheduleAutoCompact } from "./autoCompactRun";
import type { Attachment } from "./compose";
import { browserGrantId, parseBrowserGrants, parseGrants } from "./grants";
import { linkWaitEnded } from "./host";
import { autoAnswer, type PermissionMode } from "./permissions";
import { projectKey } from "./projectBook";
import { runPrompt, startQueuedPrompt } from "./promptRun";
import { dropQuestionDraft } from "./questionDrafts";
import {
  type AppState,
  connectionFor,
  connectionForThread,
  errorText,
  STORAGE,
  store,
  threadIsRemote,
  toast,
  updateThread,
  useApp,
} from "./store";
import {
  appendNotice,
  type FollowUpAnswer,
  type FollowUpQuestion,
  isRunning,
  questionItem,
  settledWait,
  type ThreadState,
} from "./thread";
import { LOCAL_HOST, splitThreadKey } from "./threadKeys";

// Read through `useApp` at call time: store.ts imports this module, so `useApp` is not defined yet
// while this one loads.
const get = () => useApp.getState();
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);

/** One answered approval, kept a moment so its card can settle into a line. */
export interface ResolvedApproval {
  rpcId: number | string;
  /** "Allowed edit src/app.ts · once". */
  text: string;
  allowed: boolean;
  at: number;
  leaving?: boolean;
}

/**
 * Says the thread's computer is away, once, for a caller that would otherwise answer every
 * pending card with its own refusal. True when there is nothing to answer on.
 */
function refuseAway(key: string): boolean {
  if (connectionForThread(key)) return false;
  toast(threadIsRemote(key) ? "That computer is not connected." : "The server is not connected.", "error");
  return true;
}

/**
 * Answer exactly this request; it leaves the queue before the reply, so a double click cannot
 * answer the next. A question also leaves its answer in the transcript, where the reader can see
 * what was asked and what they said (state/thread.ts `questionItem`).
 */
function reply(
  request: PermissionRequest,
  result: JsonObject,
  answer?: string,
  files: readonly string[] = [],
  questionAnswer?: FollowUpAnswer,
): boolean {
  // The answer goes back on the connection the request arrived on (`handleInbound`). With the
  // machine away there is nothing to answer on: the card stays, and an answer made now is refused
  // rather than dropped.
  const conn = connectionForThread(request.sessionId);
  if (!conn) {
    refuseAway(request.sessionId);
    return false;
  }
  updateThread(request.sessionId, (t) => {
    const settled = request.question ? t : settledWait(t, request.toolCallId, Date.now());
    return {
      ...settled,
      ...(request.secret?.receipt && result._meta
        ? { pendingSecretIds: [...(settled.pendingSecretIds ?? []), request.toolCallId] }
        : {}),
      permissions: settled.permissions.filter((p) => p.rpcId !== request.rpcId),
      ...(request.question && questionAnswer
        ? { questionAnswers: { ...settled.questionAnswers, [request.toolCallId]: questionAnswer } }
        : {}),
      items:
        answer || files.length
          ? [...settled.items, questionItem(request, answer ?? "", Date.now(), files)]
          : settled.items,
    };
  });
  if (request.question) dropQuestionDraft(request);
  // Another request of the same thread keeps it waiting; the last one ends the wait.
  if (!get().threads[request.sessionId]?.permissions.length) linkWaitEnded(request.sessionId);
  conn.respond(request.rpcId, result);
  return true;
}

function pendingQuestion(request: PermissionRequest): "live" | "followUp" | undefined {
  const thread = get().threads[request.sessionId];
  if (!thread) return;
  const matches = (pending: PermissionRequest) =>
    pending.rpcId === request.rpcId &&
    pending.toolCallId === request.toolCallId &&
    pending.followUpDeliveryId === request.followUpDeliveryId;
  if (thread.permissions.some(matches)) return "live";
  if (thread.followUpQuestion && matches(thread.followUpQuestion)) return "followUp";
}

function clearFollowUpQuestion(request: PermissionRequest) {
  updateThread(request.sessionId, (t) =>
    t.followUpQuestion?.rpcId === request.rpcId
      ? { ...t, followUpQuestion: undefined, followUpBatch: undefined, followUpDeliveryId: undefined }
      : t,
  );
  dropQuestionDraft(request);
}

function followUpPrompt(batch: FollowUpQuestion[]): { text: string; attachments: Attachment[] } {
  const attachments: Attachment[] = [];
  let images = 0;
  const answers = batch.map((entry) => {
    const answer = entry.answer!;
    const parts = [answer.text];
    for (const attachment of answer.attachments) {
      if (attachment.kind === "text") {
        parts.push(`Pasted text:\n${attachment.text}`);
      } else if (attachment.kind === "file") {
        if (attachment.path) {
          parts.push(`Attached file \`${attachment.name}\`: ${attachment.path}`);
          attachments.push(attachment);
        } else if (attachment.text !== undefined) {
          parts.push(`Attached file \`${attachment.name}\`:\n${attachment.text}`);
        }
      } else {
        parts.push(`Attached image ${++images}: ${attachment.name}`);
        attachments.push(attachment);
      }
    }
    return parts.filter(Boolean).join("\n");
  });
  const text =
    batch.length === 1
      ? answers[0]!
      : batch
          .map(
            (entry, index) =>
              `${entry.request.question?.text ?? entry.request.title} [${entry.id}]: ${answers[index]}`,
          )
          .join("\n");
  return { text, attachments };
}

function removeFollowUpBatches(thread: ThreadState, ids: readonly string[]): Partial<ThreadState> {
  const backlog = (thread.followUpBacklog ?? []).filter((entry) => !ids.includes(entry.deliveryId));
  if (!thread.followUpDeliveryId || !ids.includes(thread.followUpDeliveryId)) {
    return { followUpBacklog: backlog };
  }
  const [next, ...remaining] = backlog;
  return {
    followUpBacklog: remaining,
    followUpDeliveryId: next?.deliveryId,
    followUpBatch: next?.batch,
    followUpQuestion: next?.batch.find((entry) => !entry.answer)?.request,
  };
}

function putFollowUpBatch(
  thread: ThreadState,
  batch: FollowUpQuestion[],
  deliveryId?: string,
): Partial<ThreadState> {
  if (deliveryId && thread.followUpQuestion && thread.followUpDeliveryId !== deliveryId) {
    const backlog = [...(thread.followUpBacklog ?? [])];
    const index = backlog.findIndex((entry) => entry.deliveryId === deliveryId);
    if (index < 0) backlog.push({ deliveryId, batch });
    else backlog[index] = { deliveryId, batch };
    return { followUpBacklog: backlog };
  }
  return {
    followUpBatch: batch,
    followUpDeliveryId: deliveryId,
    followUpQuestion: batch.find((entry) => !entry.answer)?.request,
  };
}

function sendFollowUpBatch(sessionId: string, incoming?: FollowUpQuestion[], incomingDeliveryId?: string) {
  const thread = get().threads[sessionId];
  const batch = incoming ?? thread?.followUpBatch;
  if (!batch?.length || batch.some((entry) => !entry.answer)) return;
  const { text, attachments } = followUpPrompt(batch);
  const deliveryId = incoming ? incomingDeliveryId : thread?.followUpDeliveryId;
  updateThread(sessionId, (t) => ({
    ...t,
    ...(deliveryId
      ? removeFollowUpBatches(t, [deliveryId])
      : { followUpQuestion: undefined, followUpBatch: undefined, followUpDeliveryId: undefined }),
    queue:
      deliveryId && !t.queue.some((item) => item.id === deliveryId) && t.queueDispatch?.id !== deliveryId
        ? [...t.queue, { id: deliveryId, text, extras: { links: [], attachments }, followUpDelivery: true }]
        : t.queue,
  }));
  if (deliveryId) void startQueuedPrompt(sessionId);
  else void runPrompt(sessionId, text, { links: [], attachments });
}

export function receiveFollowUpQuestions(
  sessionId: string,
  incoming: FollowUpQuestion[],
  deliveryId?: string,
  revision?: number,
) {
  const thread = get().threads[sessionId];
  if (
    !thread ||
    !incoming.length ||
    (revision !== undefined
      ? revision <=
        (deliveryId ? (thread.followUpRevisions?.[deliveryId] ?? -1) : (thread.followUpRevision ?? -1))
      : incoming.every((entry) => thread.completedQuestionCalls?.includes(entry.request.toolCallId)))
  )
    return;
  const ids = incoming.map((entry) => entry.request.toolCallId);
  const pending = thread.permissions.filter((request) => ids.includes(request.toolCallId));
  const cache = thread.questionAnswers ?? {};
  const batch = incoming.map((entry) => ({
    ...entry,
    request: {
      ...entry.request,
      asyncFollowUp: true,
      ...(revision === undefined ? {} : { followUpDeliveryId: deliveryId }),
    },
    answer: revision === undefined ? (entry.answer ?? cache[entry.request.toolCallId]) : entry.answer,
  }));
  const dismissed = batch.some((entry) => entry.answer?.dismissed);
  const answered = !dismissed && batch.every((entry) => entry.answer);
  updateThread(sessionId, (t) => ({
    ...t,
    permissions: t.permissions.filter((request) => !ids.includes(request.toolCallId)),
    completedQuestionCalls: [...new Set([...(t.completedQuestionCalls ?? []), ...ids])],
    followUpRevision: revision ?? t.followUpRevision,
    ...(revision !== undefined && deliveryId
      ? { followUpRevisions: { ...t.followUpRevisions, [deliveryId]: revision } }
      : {}),
    ...(answered || dismissed
      ? deliveryId
        ? removeFollowUpBatches(t, [deliveryId])
        : {}
      : putFollowUpBatch(t, batch, deliveryId)),
  }));
  const conn = connectionForThread(sessionId);
  for (const request of pending) conn?.respond(request.rpcId, permissionCancelled);
  if (pending.length && !get().threads[sessionId]?.permissions.length) linkWaitEnded(sessionId);
  if (answered) sendFollowUpBatch(sessionId, batch, deliveryId);
}

export function receiveFollowUpUpdate(sessionId: string, metadata: JsonObject): boolean {
  const revision = typeof metadata.followUpRevision === "number" ? metadata.followUpRevision : undefined;
  const deliveryId = str(metadata.followUpDeliveryId);
  const replaced = Array.isArray(metadata.followUpReplaces)
    ? metadata.followUpReplaces.flatMap((value) => (typeof value === "string" ? [value] : []))
    : [];
  if (replaced.length) {
    const pending =
      get().threads[sessionId]?.permissions.filter(
        (request) => !!request.followUpDeliveryId && replaced.includes(request.followUpDeliveryId),
      ) ?? [];
    updateThread(sessionId, (t) => ({
      ...t,
      followUpResolvedDeliveryIds: [...new Set([...(t.followUpResolvedDeliveryIds ?? []), ...replaced])],
      permissions: t.permissions.filter((request) => !pending.includes(request)),
      queue: t.queue.filter((item) => !item.followUpDelivery || !replaced.includes(item.id)),
      ...(t.followUpReceiptHold && replaced.includes(t.followUpReceiptHold)
        ? { queueHeld: undefined, followUpReceiptHold: undefined }
        : {}),
      ...removeFollowUpBatches(t, replaced),
    }));
    const conn = connectionForThread(sessionId);
    for (const request of pending) {
      dropQuestionDraft(request);
      conn?.respond(request.rpcId, permissionCancelled);
    }
    if (pending.length && !get().threads[sessionId]?.permissions.length) linkWaitEnded(sessionId);
  }
  if (Array.isArray(metadata.followUpActiveAnswers) && revision !== undefined && deliveryId) {
    const thread = get().threads[sessionId];
    if (!thread || revision <= (thread.followUpRevisions?.[deliveryId] ?? -1)) return true;
    const answered = new Map(
      metadata.followUpActiveAnswers.flatMap((value) => {
        const entry = obj(value);
        const id = str(entry?.toolCallId);
        const answer = str(entry?.answer);
        return id && answer ? [[id, answer] as const] : [];
      }),
    );
    const pending = thread.permissions.filter(
      (request) => request.followUpDeliveryId === deliveryId && answered.has(request.toolCallId),
    );
    updateThread(sessionId, (t) => ({
      ...t,
      followUpRevision: revision,
      followUpRevisions: { ...t.followUpRevisions, [deliveryId]: revision },
      permissions: t.permissions.filter((request) => !pending.includes(request)),
      completedQuestionCalls: [...new Set([...(t.completedQuestionCalls ?? []), ...answered.keys()])],
      items: [
        ...t.items,
        ...pending.map((request) => questionItem(request, answered.get(request.toolCallId)!, Date.now())),
      ],
    }));
    const conn = connectionForThread(sessionId);
    for (const request of pending) {
      dropQuestionDraft(request);
      conn?.respond(request.rpcId, permissionCancelled);
    }
    if (pending.length && !get().threads[sessionId]?.permissions.length) linkWaitEnded(sessionId);
    return true;
  }
  if (metadata.followUpResolved === true && revision !== undefined && deliveryId) {
    const thread = get().threads[sessionId];
    if (!thread || revision <= (thread.followUpRevisions?.[deliveryId] ?? -1)) return true;
    const pending = thread.permissions.filter((request) => request.followUpDeliveryId === deliveryId);
    updateThread(sessionId, (t) => ({
      ...t,
      followUpRevision: revision,
      followUpRevisions: { ...t.followUpRevisions, [deliveryId]: revision },
      followUpResolvedDeliveryId: deliveryId,
      followUpResolvedDeliveryIds: [...new Set([...(t.followUpResolvedDeliveryIds ?? []), deliveryId])],
      queue: t.queue.filter((item) => item.id !== deliveryId || !item.followUpDelivery),
      queueHeld: t.followUpReceiptHold === deliveryId ? undefined : t.queueHeld,
      followUpReceiptHold: t.followUpReceiptHold === deliveryId ? undefined : t.followUpReceiptHold,
      permissions: t.permissions.filter((request) => request.followUpDeliveryId !== deliveryId),
      completedQuestionCalls: [
        ...new Set([...(t.completedQuestionCalls ?? []), ...pending.map((p) => p.toolCallId)]),
      ],
      ...removeFollowUpBatches(t, [deliveryId]),
    }));
    const conn = connectionForThread(sessionId);
    for (const request of pending) {
      dropQuestionDraft(request);
      conn?.respond(request.rpcId, permissionCancelled);
    }
    if (pending.length && !get().threads[sessionId]?.permissions.length) linkWaitEnded(sessionId);
    if (metadata.followUpDisposition === "dismissed") {
      void runRequestedCompaction(sessionId)
        .catch(() => undefined)
        .then(() => {
          void startQueuedPrompt(sessionId);
          scheduleAutoCompact(sessionId);
        });
    } else if (thread.followUpReceiptHold === deliveryId) {
      void startQueuedPrompt(sessionId);
    }
    return true;
  }
  const followUp = obj(metadata.followUpQuestion);
  if (!followUp) return false;
  if (revision !== undefined && !deliveryId) return true;
  const raw = Array.isArray(metadata.followUpQuestions)
    ? metadata.followUpQuestions
    : [{ id: "0", request: followUp }];
  const batch = raw.flatMap((value) => {
    const entry = obj(value);
    const wire = obj(entry?.request);
    const toolCallId = str(obj(wire?.toolCall)?.toolCallId);
    if (!wire || !toolCallId) return [];
    const request = parsePermissionRequest(`follow-up:${toolCallId}`, { ...wire, sessionId });
    if (!request?.question) return [];
    const answer = str(entry?.answer);
    return [
      {
        id: str(entry?.id) ?? "0",
        request,
        ...(answer ? { answer: { text: answer, attachments: [] } } : {}),
      },
    ];
  });
  receiveFollowUpQuestions(sessionId, batch, deliveryId, revision);
  return true;
}

function answerFollowUp(request: PermissionRequest, answer: FollowUpAnswer): boolean {
  const batch = get().threads[request.sessionId]?.followUpBatch;
  if (!batch) return false;
  const updated = batch.map((entry) =>
    entry.request.toolCallId === request.toolCallId ? { ...entry, answer } : entry,
  );
  updateThread(request.sessionId, (t) => ({
    ...t,
    followUpBatch: updated,
    followUpQuestion: updated.find((entry) => !entry.answer)?.request,
  }));
  dropQuestionDraft(request);
  sendFollowUpBatch(request.sessionId);
  return true;
}

const pendingFollowUpAnswers = new Set<string>();

function answerStoredQuestion(
  request: PermissionRequest,
  result: JsonObject,
  answer: string,
  files: readonly string[],
  answerValue: FollowUpAnswer,
): boolean {
  const deliveryId = request.followUpDeliveryId;
  const conn = connectionForThread(request.sessionId);
  if (!deliveryId || !conn) {
    refuseAway(request.sessionId);
    return false;
  }
  const key = `${request.sessionId}\0${deliveryId}\0${request.toolCallId}`;
  if (pendingFollowUpAnswers.has(key)) return false;
  pendingFollowUpAnswers.add(key);
  void conn
    .request(
      Method.followUpAnswer,
      {
        sessionId: splitThreadKey(request.sessionId).id,
        deliveryId,
        toolCallId: request.toolCallId,
        response: result,
      },
      threadIsRemote(request.sessionId) ? 20_000 : 10_000,
    )
    .then((response) => {
      const received = obj(response);
      const metadata = obj(obj(obj(received?.update)?._meta)?.rustcode);
      if (metadata) receiveFollowUpUpdate(request.sessionId, metadata);
      if (received?.result !== "accepted" && received?.result !== "replayed") {
        toast("That question was already answered on another client.", "info");
        return;
      }
      if (pendingQuestion(request) === "live") reply(request, result, answer, files, answerValue);
      const said = [answer, files.length ? plural(files.length, "file") : ""].filter(Boolean).join(" · ");
      settleLine(
        request,
        answerValue.dismissed ? "Dismissed the question" : `Answered: ${said}`,
        !answerValue.dismissed,
      );
    })
    .catch((error) => toast(errorText(error), "error"))
    .finally(() => pendingFollowUpAnswers.delete(key));
  return true;
}

export function answerPermission(request: PermissionRequest, option: PermissionOption | null) {
  if (request.secret) return;
  const pending = request.question ? pendingQuestion(request) : undefined;
  if (request.question && !pending) return;
  if (request.question && request.followUpDeliveryId) {
    const dismissed = !option || (!isAllow(option.kind) && !!option.kind);
    answerStoredQuestion(
      request,
      option ? permissionSelected(option.id) : permissionCancelled,
      option?.name ?? "",
      [],
      { text: option?.name ?? "", attachments: [], dismissed },
    );
    return;
  }
  if (pending === "followUp") {
    if (option && (isAllow(option.kind) || !option.kind)) {
      if (refuseAway(request.sessionId)) return;
      if (!answerFollowUp(request, { text: option.name, attachments: [] })) {
        clearFollowUpQuestion(request);
        void runPrompt(request.sessionId, option.name);
      }
      settleLine(request, `Answered: ${option.name}`, true);
    } else {
      clearFollowUpQuestion(request);
      settleLine(request, "Dismissed the question", false);
      void runRequestedCompaction(request.sessionId)
        .catch(() => undefined)
        .then(() => {
          void startQueuedPrompt(request.sessionId);
          scheduleAutoCompact(request.sessionId);
        });
    }
    return;
  }
  const answered = reply(
    request,
    option ? permissionSelected(option.id) : permissionCancelled,
    request.question ? (option?.name ?? "Declined") : undefined,
    [],
    request.question
      ? {
          text: option?.name ?? "",
          attachments: [],
          dismissed: !option || (!isAllow(option.kind) && !!option.kind),
        }
      : undefined,
  );
  if (answered && request.question)
    settleLine(request, option ? `Answered: ${option.name}` : "Dismissed the question", !!option);
  if (!answered || request.question) return;
  settleApproval(request, option);
  // An hour's grant and a browser site grant are the engine's to keep: list them again to show them.
  if (option && (optionScope(option) === "hour" || option.id === BROWSER_SITE_OPTION)) void refreshGrants();
}

/** How long an answered card stays as one settled line before it leaves. */
export const RESOLVED_APPROVAL_MS = 1800;
export const RESOLVED_EXIT_MS = 140;

/**
 * The card an answer just closed folds into one line in place ("Allowed edit
 * src/app.ts · once") for a moment, so the answer has a visible result instead
 * of the card vanishing under the pointer.
 */
function settleApproval(request: PermissionRequest, option: PermissionOption | null) {
  const scope = option ? optionScope(option) : "decline";
  const text = option ? resolvedLine(request, option) : `Declined ${approvalSubject(request)}`;
  settleLine(request, text, scope !== "decline");
}

/** The settled line itself, for an approval or an answered question (`ResolvedApprovalBar`). */
function settleLine(request: PermissionRequest, text: string, allowed: boolean) {
  const threadId = request.sessionId;
  const previous = resolvedTimers.get(threadId);
  if (previous) clearTimeout(previous);
  set((s) => ({
    resolvedApprovals: {
      ...s.resolvedApprovals,
      [threadId]: { rpcId: request.rpcId, text, allowed, at: Date.now() },
    },
  }));
  const timer = setTimeout(() => {
    set((s) => {
      // A later answer replaced it: that one owns the line and its own timer.
      const current = s.resolvedApprovals[threadId];
      if (current?.rpcId !== request.rpcId) return s;
      return { resolvedApprovals: { ...s.resolvedApprovals, [threadId]: { ...current, leaving: true } } };
    });
    const exit = setTimeout(() => {
      resolvedTimers.delete(threadId);
      set((s) => {
        if (s.resolvedApprovals[threadId]?.rpcId !== request.rpcId) return s;
        const { [threadId]: _gone, ...rest } = s.resolvedApprovals;
        return { resolvedApprovals: rest };
      });
    }, RESOLVED_EXIT_MS);
    resolvedTimers.set(threadId, exit);
  }, RESOLVED_APPROVAL_MS);
  resolvedTimers.set(threadId, timer);
}

const resolvedTimers = new Map<string, ReturnType<typeof setTimeout>>();

// ---------------------------------------------------------------- timed grants

/**
 * `_rustcode/permissions`: the "Allow for 1 hour" grants still in force, with
 * what each covers and when it ends. An engine without the method lists none.
 */
export async function refreshGrants(conn: AcpConnection | null = connectionFor("")): Promise<void> {
  if (!conn) return;
  try {
    const answer = await conn.request(Method.permissions, {}, 10_000);
    if (connectionFor("") === conn)
      set({ grants: parseGrants(answer), browserGrants: parseBrowserGrants(answer) });
  } catch {
    // An older engine has none to list; what is known stays as it is.
  }
}

/** Revoke one timed grant; the engine answers with the list as it stands then. */
export async function revokeGrant(id: string): Promise<void> {
  const conn = connectionFor("");
  if (!conn) return;
  try {
    const answer = await conn.request(Method.permissionsRevoke, { id }, 10_000);
    if (connectionFor("") === conn)
      set({ grants: parseGrants(answer), browserGrants: parseBrowserGrants(answer) });
  } catch (error) {
    toast(`Could not revoke it: ${errorText(error)}`, "error");
  }
}

/** The option id of a browser card's "Allow <host> for this thread" (engine computer_use/grants.rs). */
const BROWSER_SITE_OPTION = "allow-site";

/**
 * Stop a thread's browser: the engine drops its site grants and closes the browser, and the
 * browser cards still waiting are answered as declined.
 */
export async function stopBrowser(threadId: string): Promise<void> {
  for (const request of get().threads[threadId]?.permissions ?? []) {
    if (request.toolCallId.startsWith("computer-use-")) answerPermission(request, null);
  }
  set((s) => {
    const { [threadId]: _gone, ...rest } = s.browserGrants;
    return { browserGrants: rest };
  });
  await revokeGrant(browserGrantId(threadId));
}

/** Approve eligible requests on this thread once. */
export function approveAll(threadId: string) {
  // The answers go over the thread's own connection; with the machine away, one refusal is said
  // once, not once per card.
  if (refuseAway(threadId)) return;
  const thread = get().threads[threadId];
  if (!thread) return;
  for (const request of thread.permissions) {
    const option = bulkApprovalOption(request, thread.cwd);
    if (option) reply(request, permissionSelected(option.id));
  }
}

// ---------------------------------------------------------------- permission mode

/** The project a thread belongs to, as Settings › Permissions files a project's access. */
function threadProject(s: AppState, threadId: string): string {
  const thread = s.threads[threadId];
  const summary = thread ? undefined : s.sessions.find((x) => x.id === threadId);
  const path =
    thread?.worktree?.repo || thread?.cwd || summary?.worktree?.repo || summary?.repo || summary?.cwd;
  return path ? projectKey(path) : "";
}

/** What a new thread in `project` gets: the project's own default, else the default. */
export function defaultModeFor(s: AppState, project: string | undefined): PermissionMode {
  if (!project) return s.defaultPermissionMode;
  return s.projectPermissionModes[projectKey(project)] ?? s.defaultPermissionMode;
}

/**
 * What `threadId` may do without asking: its own choice, else, for a delegate, what its machine
 * runs it at (the engine starts some with no app), else its project's default, else the default. A thread nobody chose for follows the default as it changes, so raising the default to
 * Full access reaches the threads already open. `cwd` names a new thread's folder.
 */
export function permissionModeOf(s: AppState, threadId: string | undefined, cwd?: string): PermissionMode {
  if (!threadId) return s.newThreadPermissionMode ?? defaultModeFor(s, cwd);
  const own = s.permissionModes[threadId];
  if (own) return own !== "full" && s.handedAccess[threadId] && parentIsFull(s, threadId) ? "full" : own;
  const delegated = s.sessions.find((x) => x.id === threadId)?.access;
  if (delegated) return delegated;
  // Most people set no project defaults: no lookup for the thread's folder then.
  if (!Object.keys(s.projectPermissionModes).length) return s.defaultPermissionMode;
  return defaultModeFor(s, threadProject(s, threadId));
}

/** Whether the thread that started this delegate, on the same machine, runs at Full access now. */
function parentIsFull(s: AppState, threadId: string): boolean {
  const parent = s.sessions.find((x) => x.id === threadId)?.parent;
  if (!parent?.id || (parent.relationship ?? "delegate") !== "delegate") return false;
  if (splitThreadKey(parent.id).host !== splitThreadKey(threadId).host) return false;
  return permissionModeOf(s, parent.id) === "full";
}

/**
 * Give a new delegate the access its parent hands out. Unlike a choice (`setPermissionMode`), it
 * rises to Full with the parent: turning Full access on reaches the delegates already at work.
 */
export function handOutAccess(threadId: string, mode: PermissionMode) {
  setPermissionMode(threadId, mode);
  set((s) => ({ handedAccess: { ...s.handedAccess, [threadId]: true } }));
  store(STORAGE.handedAccess, JSON.stringify(get().handedAccess));
}

/** Whether a thread has its own access, rather than following its project's or the default. */
export function hasOwnPermissionMode(s: AppState, threadId: string | undefined): boolean {
  return !!threadId && s.permissionModes[threadId] !== undefined;
}

/** What a thread would follow without its own choice: its project's default, else the default. */
export function inheritedModeOf(s: AppState, threadId: string | undefined, cwd?: string): PermissionMode {
  return defaultModeFor(s, threadId ? threadProject(s, threadId) : cwd);
}

/**
 * Settings › Permissions › Default access: what threads may do without asking, unless a project or
 * the thread itself says otherwise. Threads that follow it change with it, so a thread does not stay
 * at Ask after the user chose Full access. Requests already waiting that it now allows are answered.
 */
export function setDefaultPermissionMode(mode: PermissionMode) {
  if (get().defaultPermissionMode === mode) return;
  set({ defaultPermissionMode: mode });
  store(STORAGE.permissionMode, mode);
  answerAllowedWaiting();
}

/** A project's own default (`null` follows the default again); applied at once, like the default. */
export function setProjectPermissionMode(
  project: string,
  mode: PermissionMode | null,
  options: { fromServer?: boolean } = {},
) {
  const key = projectKey(project);
  if (!key) return;
  const modes = { ...get().projectPermissionModes };
  if (mode) modes[key] = mode;
  else delete modes[key];
  set({ projectPermissionModes: modes });
  store(STORAGE.projectPermissionModes, JSON.stringify(modes));
  answerAllowedWaiting();
  // The same project override the Settings scope pill's project edits, on this machine's server,
  // so the engine resolves a thread's access through it too. Not echoed back when it came from there.
  if (!options.fromServer)
    void import("./settingsScope")
      .then((scope) => scope.writeProjectSetting(LOCAL_HOST, key, "default-permission-mode", mode))
      .catch(() => undefined);
}

/**
 * Set what `threadId` may do without asking, from the composer's pill: only that thread, or (for a
 * thread not started yet) the next one. `null` drops the thread's own choice, so it follows its
 * project's default again. Requests already waiting that the mode now allows are answered.
 */
export function setPermissionMode(threadId: string | undefined, mode: PermissionMode | null) {
  if (!threadId) {
    set({ newThreadPermissionMode: mode });
    return;
  }
  const modes = { ...get().permissionModes };
  if (mode) modes[threadId] = mode;
  else delete modes[threadId];
  const { [threadId]: handed, ...handedAccess } = get().handedAccess;
  set({ permissionModes: modes, handedAccess });
  store(STORAGE.permissionModes, JSON.stringify(modes));
  if (handed) store(STORAGE.handedAccess, JSON.stringify(handedAccess));
  answerWaiting(threadId);
  for (const id of Object.keys(handedAccess)) answerWaiting(id);
  syncAccess();
}

/** Drop the own access of every thread listed, so each follows its project's default again. */
export function clearPermissionModes(threadIds: readonly string[]) {
  const modes = { ...get().permissionModes };
  const handedAccess = { ...get().handedAccess };
  for (const id of threadIds) {
    delete modes[id];
    delete handedAccess[id];
  }
  set({ permissionModes: modes, handedAccess });
  store(STORAGE.permissionModes, JSON.stringify(modes));
  store(STORAGE.handedAccess, JSON.stringify(handedAccess));
  answerAllowedWaiting();
}

/** Answer what `threadId` waits on that its access now allows. */
function answerWaiting(threadId: string) {
  const pending = get().threads[threadId]?.permissions ?? [];
  if (!pending.length) return;
  // With the machine away nothing can be answered: one refusal, not one per pending card.
  if (refuseAway(threadId)) return;
  const mode = permissionModeOf(get(), threadId);
  for (const request of pending) {
    const option = autoAnswer(request, mode);
    if (option) reply(request, permissionSelected(option.id));
  }
}

/** After a default changed: every waiting thread answers what its access now allows. */
function answerAllowedWaiting() {
  for (const [id, thread] of Object.entries(get().threads)) if (thread.permissions.length) answerWaiting(id);
  syncAccess();
}

/** Where a requested secret goes: a dotenv file, the thread's command environment, or both. */
export function secretTargets(secret: NonNullable<PermissionRequest["secret"]>): string[] {
  const targets = secret.destination ? [`saved to ${secret.destination}`] : [];
  if (secret.env) targets.push(`$${secret.name} set for this thread's commands, in memory only`);
  return targets;
}

export function receiveSecretResult(sessionId: string, result: JsonObject) {
  const thread = get().threads[sessionId];
  const id = str(result.id);
  if (!thread || !id) return;
  const submitted = thread.pendingSecretIds?.includes(id);
  const pending = thread.permissions.find((p) => p.secret?.receipt && p.toolCallId === id);
  if (!submitted && !pending) return;
  const saved = result.status === "saved";
  const failed = result.status === "failed";
  const text = saved ? "Secret saved." : failed ? "Could not save the secret." : "Secret request closed.";
  const resume = submitted && !isRunning(thread) && (saved || failed);
  updateThread(sessionId, (t) => {
    const next = {
      ...(pending ? settledWait(t, id, Date.now()) : t),
      pendingSecretIds: t.pendingSecretIds?.filter((key) => key !== id),
      permissions: t.permissions.filter((p) => p !== pending),
    };
    return resume
      ? {
          ...next,
          queue: [
            ...next.queue,
            {
              id,
              text: saved ? "Secret saved. Continue without reading or printing the destination file." : text,
              extras: { links: [], attachments: [] },
            },
          ],
        }
      : appendNotice(next, text, saved ? "info" : "warning");
  });
  if (pending && !get().threads[sessionId]?.permissions.length) linkWaitEnded(sessionId);
  toast(text, saved ? "info" : "error");
  if (resume) void startQueuedPrompt(sessionId);
}

/** Secret values travel only on the originating connection, never into items or drafts. */
export function answerSecret(request: PermissionRequest, value: string | null): boolean {
  if (!request.secret || pendingQuestion(request) !== "live") return false;
  const result: JsonObject =
    value === null
      ? permissionCancelled
      : {
          ...permissionSelected("secret_save"),
          _meta: { rustcode: { secret: value } },
        };
  const answered = reply(request, result);
  if (answered) {
    const text = value === null ? "Declined" : `Sent ${request.secret.name} privately`;
    settleLine(request, text, value !== null);
  }
  return answered;
}

/**
 * Answer a question with what its form holds: options, words, files, or a file beside either
 * (`lib/questionAnswer.ts`). False when nothing was sent, so the form keeps its draft: it held no
 * answer, or the thread's computer is away.
 */
export function answerQuestion(request: PermissionRequest, choice: QuestionChoice): boolean {
  if (request.secret) return false;
  const pending = pendingQuestion(request);
  if (!pending) return false;
  const shaped = shapeQuestionAnswer(request, choice);
  if (!shaped) return false;
  if (request.followUpDeliveryId) {
    return answerStoredQuestion(request, shaped.result, shaped.answer, shaped.files, {
      text: shaped.answer,
      attachments: [...choice.attachments],
    });
  }
  if (pending === "followUp") {
    if (refuseAway(request.sessionId)) return false;
    const answer = { text: shaped.answer, attachments: [...choice.attachments] };
    if (!answerFollowUp(request, answer)) {
      clearFollowUpQuestion(request);
      const { text, attachments } = followUpPrompt([{ id: "0", request, answer }]);
      void runPrompt(request.sessionId, text, { links: [], attachments });
    }
    const said = [shaped.answer, shaped.files.length ? plural(shaped.files.length, "file") : ""]
      .filter(Boolean)
      .join(" · ");
    settleLine(request, `Answered: ${said}`, true);
    return true;
  }
  if (
    !reply(request, shaped.result, shaped.answer, shaped.files, {
      text: shaped.answer,
      attachments: [...choice.attachments],
    })
  )
    return false;
  const said = [shaped.answer, shaped.files.length ? plural(shaped.files.length, "file") : ""]
    .filter(Boolean)
    .join(" · ");
  settleLine(request, `Answered: ${said}`, true);
  return true;
}

export function answerQuestionOptions(request: PermissionRequest, options: PermissionOption[]) {
  answerQuestion(request, { options, text: "", attachments: [] });
}

export function answerQuestionText(request: PermissionRequest, text: string) {
  answerQuestion(request, { options: [], text, attachments: [] });
}
