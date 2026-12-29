// What the user has put into each waiting question's form: the options ticked, the words written
// and the files attached. Each question keeps its own, apart from the composer's draft, so
// switching threads, or a later question taking the bar first, loses none of it. A draft is
// dropped once its question is answered or dismissed (state/store.ts `reply`); a send that fails
// leaves it, and the form still has it.

import type { PermissionRequest } from "../acp/types";
import type { Attachment } from "./compose";

export interface QuestionDraft {
  ticked: string[];
  text: string;
  attachments: Attachment[];
}

export const emptyQuestionDraft: QuestionDraft = { ticked: [], text: "", attachments: [] };

const drafts = new Map<string, QuestionDraft>();

type DraftRequest = Pick<PermissionRequest, "sessionId" | "rpcId" | "toolCallId">;

export const questionKey = (request: DraftRequest) =>
  `${request.sessionId}\u0000${request.toolCallId || `rpc:${request.rpcId}`}`;

export function questionDraft(request: DraftRequest): QuestionDraft {
  return drafts.get(questionKey(request)) ?? emptyQuestionDraft;
}

export function saveQuestionDraft(request: DraftRequest, draft: QuestionDraft) {
  const empty = !draft.ticked.length && !draft.text && !draft.attachments.length;
  if (empty) drafts.delete(questionKey(request));
  else drafts.set(questionKey(request), draft);
}

export function dropQuestionDraft(request: DraftRequest) {
  drafts.delete(questionKey(request));
}
