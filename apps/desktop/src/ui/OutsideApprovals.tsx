import { useState } from "react";
import type { ConnectionRequest } from "../state/connectionQueue";
import { answerOutsideCall } from "../state/outside";
import { Action } from "./settingsKit";

export function OutsideCallCard({ request }: { request: Extract<ConnectionRequest, { kind: "call" }> }) {
  const { host, machine, item } = request;
  const [busy, setBusy] = useState(false);
  const answer = async (allow: boolean) => {
    if (busy) return;
    setBusy(true);
    await answerOutsideCall(item.id, allow, host);
    setBusy(false);
  };

  return (
    <div
      role="alertdialog"
      aria-label={`${item.clientName} asks to run ${item.tool}`}
      className="elevated pointer-events-auto flex flex-col gap-2 rounded-2xl p-4 rc-in"
    >
      <div className="font-medium text-body text-fg">
        {item.clientName} wants to run {item.tool}
      </div>
      <div className="text-caption text-fg-faint">On {machine}</div>
      <div className="selectable break-words text-callout text-fg-muted">{item.summary}</div>
      <div className="text-caption text-fg-faint">
        An outside app is not one of your threads, so their access, Full access included, does not cover it.
      </div>
      <div className="flex justify-end gap-2">
        <Action danger disabled={busy} onClick={() => void answer(false)}>
          Decline
        </Action>
        <Action prominent disabled={busy} onClick={() => void answer(true)}>
          Allow
        </Action>
      </div>
    </div>
  );
}
