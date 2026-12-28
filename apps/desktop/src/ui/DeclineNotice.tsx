import type { PermissionRequest } from "../acp/types";
import { proposedPlan } from "../lib/approval";
import { ShieldAlert } from "./icons";

export function redirectFor(request?: PermissionRequest, queue = false) {
  if (!request || request.question || request.secret) return;
  const decline =
    request.options.find((o) => o.kind === "reject_once") ??
    request.options.find((o) => o.kind === "reject_always");
  if (!decline) return;
  const plan = !!proposedPlan(request);
  const action = queue ? "queue" : "send";
  return {
    request,
    decline,
    plan,
    placeholder: plan ? "Keep planning with feedback…" : "Send to deny and redirect…",
    tip: plan ? `Keep planning and ${action} feedback` : `Deny and ${action}`,
  };
}

export function DeclineNotice({
  redirect,
  waiting,
  confirm,
}: {
  redirect: NonNullable<ReturnType<typeof redirectFor>>;
  waiting: number;
  confirm?: boolean;
}) {
  const position = waiting > 1 ? `request 1 of ${waiting}` : "this request";
  return (
    <div
      role="status"
      className={`flex min-h-8 min-w-0 items-center gap-2 px-4 pt-2 text-callout rc-in ${redirect.plan ? "text-fg-muted" : "text-warning"}`}
    >
      {!redirect.plan && <ShieldAlert size={14} className="shrink-0" />}
      <span className="min-w-0 break-words font-medium">
        {confirm
          ? redirect.plan
            ? "Press Enter again to send feedback and keep planning"
            : `Press Enter again to deny ${position} and redirect the agent`
          : redirect.plan
            ? `Send feedback${waiting > 1 ? ` on ${position}` : ""} to keep planning without building`
            : `Sending denies ${position} and redirects the agent`}
      </span>
    </div>
  );
}
