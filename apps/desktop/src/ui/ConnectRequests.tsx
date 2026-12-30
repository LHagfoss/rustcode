// A device asking to connect, answered from anywhere in the app (docs/remote.md › Connection
// requests). It found this computer on the network and tapped Connect; the gateway holds the
// request and this asks: "<device> wants to connect", Deny or Accept. Accept shows the code the
// device now asks for, large, with Copy and its countdown, until it pairs with the code or it runs
// out. The cards appear in the notification stack, including while Settings is open.
//
// The connection queue reads the machine's remote status every few seconds while the
// gateway runs, rarely while it does not, so a request reaches the user whichever page is open.

import { useState } from "react";
import type { DeviceKind, RemoteConnectRequest } from "../acp/remote";
import { type ConnectCode, clock, deviceLabel } from "../state/connectRequests";
import { answerConnectRequest, closeConnectCode } from "../state/remoteAccess";
import { CircleHelp, Copy, Monitor, Smartphone, SquareTerminal, X } from "./icons";
import { copyText, Pill, Spinner } from "./primitives";

function DeviceIcon({ kind }: { kind: DeviceKind }) {
  const Icon =
    kind === "desktop"
      ? Monitor
      : kind === "cli"
        ? SquareTerminal
        : kind === "unknown"
          ? CircleHelp
          : Smartphone;
  return <Icon size={16} className="mt-1 shrink-0 text-fg-muted" aria-hidden />;
}

export function RequestCard({
  request,
  expiresAt,
  now,
}: {
  request: RemoteConnectRequest;
  expiresAt: number;
  now: number;
}) {
  const [busy, setBusy] = useState(false);
  const answer = async (accept: boolean) => {
    if (busy || Date.now() >= expiresAt) return;
    setBusy(true);
    await answerConnectRequest(request.id, accept);
    setBusy(false);
  };
  return (
    <div
      role="group"
      aria-label={`${request.deviceName} wants to connect`}
      data-connect-request={request.id}
      className="elevated rc-toast-in pointer-events-auto p-4"
    >
      <div className="flex items-start gap-3">
        <DeviceIcon kind={request.deviceKind} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-body text-fg">{request.deviceName} wants to connect</div>
          <div className="pt-1 text-callout text-fg-muted">
            {deviceLabel(request.deviceKind, request.platform)}
            {request.remoteAddr ? ` at ${request.remoteAddr}` : ""}
          </div>
          <p className="m-0 pt-2 text-caption text-fg-faint leading-normal">
            {request.deviceKind === "desktop" && <>Can see and run all threads on this computer. </>}
            Accept only a device you have with you. This computer then shows a code to enter on it.
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2 pt-3">
        <span className="tabular flex-1 text-caption text-fg-faint">
          {clock((expiresAt - now) / 1000)} left
        </span>
        <Pill disabled={busy} onClick={() => void answer(false)}>
          Deny
        </Pill>
        <Pill prominent disabled={busy} onClick={() => void answer(true)}>
          {busy && <Spinner />}
          Accept
        </Pill>
      </div>
    </div>
  );
}

export function CodeCard({ code, now }: { code: ConnectCode; now: number }) {
  const left = (code.expiresAt - now) / 1000;
  return (
    <div
      role="group"
      aria-label={`Pairing code for ${code.deviceName}`}
      data-connect-code={code.requestId}
      className="elevated rc-toast-in pointer-events-auto p-4"
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-body text-fg">Enter this code on {code.deviceName}</div>
          <div className="pt-1 text-callout text-fg-muted">This device asks for it now. It works once.</div>
        </div>
        <button
          type="button"
          aria-label="Hide the code"
          onClick={closeConnectCode}
          className="flex size-6 shrink-0 items-center justify-center rounded-full text-fg-faint hover:bg-fill hover:text-fg active:bg-fill-strong"
        >
          <X size={12} />
        </button>
      </div>
      <div className="flex items-center gap-3 pt-3">
        <span className="tabular flex-1 select-text font-mono font-semibold text-title text-fg tracking-[0.08em]">
          {code.code}
        </span>
        <Pill aria-label="Copy the pairing code" onClick={() => void copyText(code.code)}>
          <Copy size={12} /> Copy
        </Pill>
      </div>
      <div className="tabular pt-2 text-caption text-fg-faint">
        Expires in {clock(left)}
        {code.lockedForSecs
          ? ` · Pairing is locked for ${clock(code.lockedForSecs)} after too many wrong codes`
          : ""}
      </div>
    </div>
  );
}
