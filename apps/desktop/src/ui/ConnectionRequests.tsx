import type { ConnectionQueue } from "../state/connectionQueue";
import { deviceLabel } from "../state/connectRequests";
import { toastFromTop, useToastPosition } from "../state/toastPosition";
import { CodeCard, RequestCard } from "./ConnectRequests";
import { OutsideCallCard } from "./OutsideApprovals";
import { SignInCard } from "./OutsideSignIn";

export default function ConnectionRequests({ requests, code, now }: ConnectionQueue) {
  const [position] = useToastPosition();
  const [active, ...rest] = requests;
  const queued = code ? requests : rest;
  const card = code ? (
    <CodeCard key={code.requestId} code={code} now={now} />
  ) : active?.kind === "pairing" ? (
    <RequestCard key={active.key} request={active.request} now={now} expiresAt={active.expiresAt} />
  ) : active?.kind === "signIn" ? (
    <SignInCard
      key={active.key}
      host={active.host}
      machine={active.host === "" ? null : active.machine}
      signIn={active.signIn}
      levels={active.levels}
      deadline={{ expiresAt: active.expiresAt, now }}
      floating
    />
  ) : active ? (
    <OutsideCallCard key={active.key} request={active} />
  ) : null;

  return (
    <section
      aria-label="Connection requests"
      className={`flex w-[360px] max-w-full gap-2 ${toastFromTop(position) ? "flex-col" : "flex-col-reverse"}`}
    >
      <div className="pointer-events-auto max-h-[60dvh] overflow-y-auto rounded-2xl">{card}</div>
      {queued.length > 0 && (
        <details className="elevated pointer-events-auto px-3 py-2 text-callout text-fg-muted">
          <summary className="cursor-pointer">
            {queued.length} {queued.length === 1 ? "request" : "requests"} waiting
          </summary>
          <ul className="mt-2 max-h-[15dvh] overflow-y-auto">
            {queued.map((request) => (
              <li key={request.key} className="break-words py-1">
                <span className="font-medium text-fg">{request.client}</span>
                {" · "}
                {request.machine}
                {" · "}
                {request.kind === "pairing"
                  ? deviceLabel(request.request.deviceKind, request.request.platform)
                  : request.kind === "signIn"
                    ? "Sign-in"
                    : request.item.tool}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
