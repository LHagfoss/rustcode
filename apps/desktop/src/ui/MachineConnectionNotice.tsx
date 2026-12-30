import { useState } from "react";
import { offlineParts } from "../state/machineCache";
import {
  askMachine,
  type Machine,
  machineName,
  reconnectMachine,
  setAddMachineOpen,
} from "../state/machines";
import { openMachineSettings, openSettings } from "../state/store";
import { NoticeRow, noticeCard } from "./ComposerNotice";
import { Ellipsis, Settings } from "./icons";
import { machineRecovery, recoveryLabel } from "./machineLabels";
import { ChromeButton, cx, Pill, Spinner } from "./primitives";

/**
 * Actionable connection bar for an open thread whose machine is offline, reconnecting, or needs
 * pairing: shows calm status and one-click recovery (Retry / Reconnect / Pair again) plus Machine
 * settings right inside the chat lane.
 */
export function MachineConnectionNotice({
  machine,
  machineLabel,
  since,
  reconnecting,
  hasCopy,
  unsynced,
  waitingFor,
  onContinue,
}: {
  machine?: Machine;
  machineLabel?: string;
  since?: string;
  reconnecting: boolean;
  hasCopy: boolean;
  unsynced: boolean;
  waitingFor?: "question" | "approval";
  /** Continue the thread on this computer from the copy it kept (`state/threadTakeover.ts`). */
  onContinue?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const name = machine ? machineName(machine) : machineLabel;
  const recovery = machine ? machineRecovery(machine) : null;
  const dialing = reconnecting || machine?.state === "connecting";
  const needsPair = machine?.state === "needsPairing";
  const recoverFirst = !onContinue || needsPair || machine?.state === "stopped";
  const notice = offlineParts({
    machine: name,
    since,
    reconnecting: dialing,
    hasCopy,
    unsynced,
  });
  const waitingSuffix =
    waitingFor === "question"
      ? " It is waiting for your answer there."
      : waitingFor === "approval"
        ? " It is waiting for your approval there."
        : "";
  const address = machine?.route?.address ?? machine?.routes[0]?.address;

  const onRecover = () => {
    if (!machine) return;
    if (recovery === "pair") {
      if (address) void askMachine(address, machineName(machine));
      openSettings("machines");
      setAddMachineOpen(true);
      return;
    }
    void reconnectMachine(machine);
  };

  const buttonLabel =
    recovery === "pair"
      ? "Pair again"
      : dialing && recovery === "reconnect"
        ? "Retry now"
        : recovery
          ? recoveryLabel(recovery)
          : null;

  const recover = buttonLabel && (
    <Pill key="recover" quiet disabled={recovery === "pair" && !address} onClick={onRecover}>
      {buttonLabel}
    </Pill>
  );
  const goOn = onContinue && (
    <Pill key="continue" quiet onClick={onContinue}>
      Continue here
    </Pill>
  );

  return (
    <div role="status" aria-live="polite" className={noticeCard}>
      <NoticeRow
        icon={
          dialing ? (
            <Spinner size={14} className="text-warning" />
          ) : (
            <span
              className={cx(
                "size-2 rounded-full",
                needsPair ? "bg-danger" : machine?.state === "stopped" ? "bg-fg-faint" : "bg-warning",
              )}
            />
          )
        }
        title={<span className={expanded ? "break-words" : "block truncate"}>{notice.lead}</span>}
        actions={
          <>
            {recoverFirst ? recover : goOn}
            <ChromeButton
              label="Connection details"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              <Ellipsis size={16} />
            </ChromeButton>
          </>
        }
      />
      <div hidden={!expanded} className="px-3 pb-2 text-callout text-fg-muted">
        {notice.body}
        {waitingSuffix}
        {machine && (
          <div className="flex items-center justify-end gap-1">
            {recoverFirst ? goOn : recover}
            <ChromeButton
              label={`Settings for ${machineName(machine)}`}
              tooltip="Machine settings"
              onClick={() => openMachineSettings(machine.id)}
            >
              <Settings size={14} />
            </ChromeButton>
          </div>
        )}
      </div>
    </div>
  );
}
