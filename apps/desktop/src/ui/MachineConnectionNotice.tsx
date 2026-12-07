import { offlineNotice } from "../state/machineCache";
import {
  askMachine,
  type Machine,
  machineName,
  reconnectMachine,
  setAddMachineOpen,
} from "../state/machines";
import { openMachineSettings, openSettings } from "../state/store";
import { Settings } from "./icons";
import { machineRecovery, recoveryLabel } from "./machineLabels";
import { ChromeButton, cx, Pill, rowInset, Spinner } from "./primitives";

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
  const name = machine ? machineName(machine) : machineLabel;
  const recovery = machine ? machineRecovery(machine) : null;
  const dialing = reconnecting || machine?.state === "connecting";
  const needsPair = machine?.state === "needsPairing";
  const notice = offlineNotice({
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

  return (
    <div
      role="status"
      aria-live="polite"
      className={cx("rc-in flex items-center gap-3 rounded-xl bg-surface shadow-1", rowInset)}
    >
      <span className="flex size-5 shrink-0 items-center justify-center" aria-hidden>
        {dialing ? (
          <Spinner size={14} className="text-warning" />
        ) : (
          <span
            className={cx(
              "size-2 rounded-full",
              needsPair ? "bg-danger" : machine?.state === "stopped" ? "bg-fg-faint" : "bg-warning",
            )}
          />
        )}
      </span>
      <div className="selectable min-w-0 flex-1 text-callout text-fg-muted">
        {notice}
        {waitingSuffix}
      </div>
      {machine && (
        <div className="flex shrink-0 items-center gap-1.5">
          {onContinue && (
            <Pill size="sm" prominent onClick={onContinue}>
              Continue here
            </Pill>
          )}
          {buttonLabel && (
            <Pill
              size="sm"
              prominent={needsPair || machine.state === "stopped"}
              disabled={recovery === "pair" && !address}
              onClick={onRecover}
            >
              {buttonLabel}
            </Pill>
          )}
          <ChromeButton
            label={`Settings for ${machineName(machine)}`}
            tooltip="Machine settings"
            className="bg-fill-subtle"
            onClick={() => openMachineSettings(machine.id)}
          >
            <Settings size={14} />
          </ChromeButton>
        </div>
      )}
    </div>
  );
}
