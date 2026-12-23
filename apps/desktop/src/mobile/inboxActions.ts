import { isAllow, type PermissionOption, type PermissionRequest } from "../acp/types";
import { assessApproval, grantAllowed, optionScope } from "../lib/approval";
import type { InboxItem } from "../state/inbox";
import {
  answerPermission,
  answerQuestionOptions,
  dismissInbox,
  retryThread,
  selectThread,
} from "../state/store";
import { orderedOptions } from "../ui/AttentionCards";

/** One thing a row offers, in the order the digit keys pick it. */
export interface RowAction {
  label: string;
  run: () => void;
  /** The answer the row leads with. */
  primary?: boolean;
  /** What the decided row says it did. */
  decided: string;
}

function optionLabel(option: PermissionOption): string {
  const scope = optionScope(option);
  if (scope === "once") return "Allow";
  if (scope === "hour") return "1 hour";
  if (scope === "always") return "Always";
  if (scope === "decline") return "Decline";
  return option.name;
}

function decidedLabel(option: PermissionOption): string {
  const scope = optionScope(option);
  if (scope === "hour") return "Allowed for 1 hour";
  if (scope === "once" || scope === "always") return "Approved";
  if (scope === "decline") return "Declined";
  return "Answered";
}

/**
 * The actions one row offers: the same answers the thread's own cards offer, then
 * Open and Dismiss, which every row has.
 */
export function inboxActions(item: InboxItem): RowAction[] {
  return [...rowAnswers(item), openAction(item), dismissAction(item)];
}

function openAction(item: InboxItem): RowAction {
  return { label: "Open", run: () => selectThread(item.threadId), decided: "Opened" };
}

/** Put this row away without answering it: the thread is untouched, so it goes on as it was. */
export function dismissAction(item: InboxItem): RowAction {
  return { label: "Dismiss", run: () => dismissInbox([item]), decided: "Dismissed" };
}

/** The answers a row offers, before Open and Dismiss. */
function rowAnswers(item: InboxItem): RowAction[] {
  if (item.kind === "failed") {
    return [
      {
        label: "Retry",
        run: () => void retryThread(item.threadId),
        primary: true,
        decided: "Retried",
      },
    ];
  }
  const request: PermissionRequest | undefined = item.request;
  if (!request || request.secret) return [];
  if (request.question) {
    if (request.question.multiple) return [];
    const answers = request.options.filter((option) => isAllow(option.kind) || !option.kind);
    return answers.slice(0, 7).map(
      (option, i): RowAction => ({
        label: option.name,
        run: () => answerQuestionOptions(request, [option]),
        primary: i === 0,
        decided: "Answered",
      }),
    );
  }
  const options = orderedOptions(request.options);
  const scopeOf = (scope: ReturnType<typeof optionScope>) =>
    options.find((option) => optionScope(option) === scope);
  const grants = grantAllowed(assessApproval(request, item.project));
  const scopes: ("once" | "hour" | "always")[] = grants ? ["once", "hour", "always"] : ["once"];
  const actions: RowAction[] = scopes.flatMap((scope) => {
    const option = scopeOf(scope);
    return option
      ? [
          {
            label: optionLabel(option),
            run: () => answerPermission(request, option),
            primary: scope === "once",
            decided: decidedLabel(option),
          },
        ]
      : [];
  });
  const decline = scopeOf("decline");
  if (decline) {
    actions.push({
      label: optionLabel(decline),
      run: () => answerPermission(request, decline),
      decided: decidedLabel(decline),
    });
  }
  return actions;
}
