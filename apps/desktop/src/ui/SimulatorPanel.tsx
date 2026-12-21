import { type ReactNode, useEffect } from "react";
import { useScopeMachines } from "../state/settingsScope";
import {
  bootSimulator,
  chooseSimulator,
  type MachineSimulators,
  refreshSimulators,
  type SimulatorDevice,
  type SimulatorPlatform,
  screenKey,
  shutdownSimulator,
  useSimulators,
} from "../state/simulators";
import { useApp } from "../state/store";
import { LOCAL_HOST, splitThreadKey } from "../state/threadKeys";
import { Copy, RotateCw, Smartphone } from "./icons";
import { Play, SquareStop } from "./iconsExtra";
import { ChromeButton, copyText, Pill, Spinner } from "./primitives";
import { Select } from "./Select";
import { SimulatorScreen } from "./SimulatorScreen";

/** Why this machine shows no devices, in the user's terms. */
function unavailableText(machine: MachineSimulators): string | null {
  const status = machine.status;
  if (!status || status.ios || status.android) return null;
  return [status.iosReason, status.androidReason].filter(Boolean).join(". ");
}

function groupTitle(platform: SimulatorPlatform, devices: SimulatorDevice[]): string {
  const physical = devices.some((d) => d.physical);
  if (platform === "ios") return physical ? "iOS devices" : "iOS Simulators";
  return physical ? "Android devices" : "Android emulators";
}

/**
 * The Simulator panel: the iOS Simulators and Android emulators on this
 * computer or a paired one. It lists them until one is opened, then shows
 * that device's live screen.
 */
export function SimulatorPanel() {
  const selectedId = useApp((s) => s.selectedId);
  const machines = useScopeMachines().filter((machine) => machine.online);
  const chosenHost = useSimulators((s) => s.host);
  const chosenDevice = useSimulators((s) => s.deviceId);
  const threadHost = selectedId ? splitThreadKey(selectedId).host : LOCAL_HOST;
  const host = machines.some((m) => m.host === chosenHost) ? (chosenHost ?? LOCAL_HOST) : threadHost;
  const machineName = machines.find((m) => m.host === host)?.name ?? "This computer";
  const machine = useSimulators((s) => s.byHost[host]);
  const busyByKey = useSimulators((s) => s.busy);
  const devices = machine?.devices ?? [];
  const device = devices.find((d) => d.id === chosenDevice) ?? null;
  const key = device ? screenKey(host, device.id) : "";
  const screen = useSimulators((s) => (key ? s.screens[key] : undefined));
  const busy = key ? busyByKey[key] : undefined;

  useEffect(() => {
    void refreshSimulators(host);
  }, [host]);

  const open = (target: SimulatorDevice) => {
    chooseSimulator(host, target.id);
    if (!target.booted) void bootSimulator(host, target.id);
  };
  const showDevices = () => chooseSimulator(host, null);
  const axeInstall = machine?.status?.ios && !machine.status.axe ? machine.status.axeInstall : null;
  const rawError = screen?.error ?? (device ? null : machine?.error);
  const unsupported = rawError !== null && rawError !== undefined && /method not found/i.test(rawError);
  const error = unsupported ? null : rawError;

  if (device?.booted) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {error && <ErrorLine text={error} />}
        {device.platform === "ios" && axeInstall && <AxeNotice install={axeInstall} />}
        <SimulatorScreen
          host={host}
          device={device}
          frame={screen?.frame ?? null}
          busy={busy}
          onShowDevices={showDevices}
        />
      </div>
    );
  }

  if (device && busy === "booting") {
    return (
      <Centered title={device.name} detail={[machineName, device.runtime].filter(Boolean).join(" · ")}>
        <span className="flex items-center gap-2 text-caption text-fg-muted">
          <Spinner size={12} />
          Starting… This can take a minute.
        </span>
      </Centered>
    );
  }

  const unavailable = machine ? unavailableText(machine) : null;
  const groups = (["ios", "android"] as const)
    .map((platform) => ({ platform, devices: devices.filter((d) => d.platform === platform) }))
    .filter((group) => group.devices.length > 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 px-4 pt-3 pb-2">
        {machines.length > 1 ? (
          <Select
            label="Machine"
            size="sm"
            value={host || "local"}
            options={machines.map((m) => ({ value: m.host || "local", label: m.name }))}
            onChange={(value) => chooseSimulator(value === "local" ? LOCAL_HOST : value, null)}
            className="min-w-0 max-w-[60%]"
          />
        ) : (
          <span className="min-w-0 truncate text-caption text-fg-muted">{machineName}</span>
        )}
        <span className="flex-1" />
        <ChromeButton label="List devices again" onClick={() => void refreshSimulators(host)}>
          {machine?.loading ? <Spinner size={12} /> : <RotateCw size={14} />}
        </ChromeButton>
      </div>
      {error && <ErrorLine text={error} />}
      {axeInstall && <AxeNotice install={axeInstall} />}
      {unavailable ? (
        <Centered title="No simulators on this machine" detail={unavailable} />
      ) : groups.length === 0 ? (
        <Centered
          title={machine?.loading ? "Looking for devices…" : "No devices"}
          detail="Create an iOS Simulator in Xcode or an Android virtual device in Android Studio, then list devices again."
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pt-2 pb-4">
          {groups.map((group) => (
            <section key={group.platform} className="flex flex-col gap-2">
              <h3 className="px-1 font-medium text-caption text-fg-muted">
                {groupTitle(group.platform, group.devices)}
              </h3>
              <div className="flex flex-col overflow-hidden rounded-xl bg-fill-subtle">
                {group.devices.map((d) => (
                  <DeviceRow
                    key={d.id}
                    device={d}
                    busy={busyByKey[screenKey(host, d.id)]}
                    onOpen={() => open(d)}
                    onShutdown={() => void shutdownSimulator(host, d.id)}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function DeviceRow({
  device,
  busy,
  onOpen,
  onShutdown,
}: {
  device: SimulatorDevice;
  busy: "booting" | "stopping" | undefined;
  onOpen: () => void;
  onShutdown: () => void;
}) {
  const detail = [device.runtime, device.physical ? "Physical" : null, device.booted ? "Running" : "Off"];
  return (
    <div className="flex items-center gap-3 px-3 py-2">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-fill text-fg-muted">
        <Smartphone size={16} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium text-callout text-fg">{device.name}</span>
        <span className="truncate text-caption text-fg-muted">{detail.filter(Boolean).join(" · ")}</span>
      </div>
      {device.booted && !device.physical && (
        <ChromeButton label="Shut down" disabled={!!busy} onClick={onShutdown}>
          {busy === "stopping" ? <Spinner size={12} /> : <SquareStop size={14} />}
        </ChromeButton>
      )}
      <Pill size="sm" prominent={device.booted} disabled={!!busy} onClick={onOpen}>
        {!device.booted && <Play size={12} />}
        <span>{device.booted ? "Open" : "Start"}</span>
      </Pill>
    </div>
  );
}

function AxeNotice({ install }: { install: string }) {
  return (
    <div className="mx-4 mb-2 flex items-center gap-2 text-caption text-fg-muted">
      <span className="min-w-0 flex-1 truncate">
        Taps and typing on iOS need AXe: <code className="font-mono">{install}</code>
      </span>
      <ChromeButton label="Copy install command" onClick={() => void copyText(install)}>
        <Copy size={12} />
      </ChromeButton>
    </div>
  );
}

function ErrorLine({ text }: { text: string }) {
  return (
    <p role="alert" className="mx-4 my-2 text-caption text-danger">
      {text}
    </p>
  );
}

function Centered({ title, detail, children }: { title: string; detail: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <span className="flex size-12 items-center justify-center rounded-xl bg-fill-subtle text-fg-muted">
        <Smartphone size={24} />
      </span>
      <div className="flex flex-col gap-1">
        <p className="font-medium text-callout text-fg">{title}</p>
        <p className="max-w-xs text-caption text-fg-muted">{detail}</p>
      </div>
      {children}
    </div>
  );
}
