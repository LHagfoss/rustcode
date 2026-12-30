import type { PermissionRequest } from "../acp/types";
import { proposedPlan } from "../lib/approval";
import { NoticeStrip } from "./ComposerNotice";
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
    <NoticeStrip
      wrap
      urgent={confirm && !redirect.plan}
      icon={redirect.plan ? undefined : <ShieldAlert size={14} className="text-warning" />}
      title={
        confirm
          ? redirect.plan
            ? "Press Enter again to send feedback and keep planning"
            : `Press Enter again to deny ${position} and redirect the agent`
          : redirect.plan
            ? `Send feedback${waiting > 1 ? ` on ${position}` : ""} to keep planning without building`
            : `Sending denies ${position} and redirects the agent`
      }
    />
  );
}
