import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  type WheelEvent,
} from "react";
import { useScopeMachines } from "../state/settingsScope";
import {
  bootSimulator,
  chooseSimulator,
  type MachineSimulators,
  refreshSimulators,
  type SimulatorDevice,
  type SimulatorInput,
  screenKey,
  sendSimulatorInput,
  setSimulatorStream,
  shutdownSimulator,
  useSimulators,
} from "../state/simulators";
import { useApp } from "../state/store";
import { LOCAL_HOST, splitThreadKey } from "../state/threadKeys";
import { ArrowLeft, Copy, House, Layers, Lock, Play, RotateCw, Smartphone, SquareStop } from "./icons";
import { Callout, copyText, cx, Pill, Select, Spinner, Tooltip } from "./primitives";
import { gestureFor, keyInputFor, type ScreenPoint, screenFraction } from "./simulatorGestures";

/** Wheel scrolling turns into one swipe at most this often. */
const WHEEL_SWIPE_MS = 350;

function deviceLabel(device: SimulatorDevice): string {
  const runtime = device.runtime ? ` · ${device.runtime}` : "";
  const state = device.booted ? "" : " (off)";
  return `${device.name}${runtime}${state}`;
}

/** Why this machine shows no devices, in the user's terms. */
function unavailableText(machine: MachineSimulators): string | null {
  const status = machine.status;
  if (!status || status.ios || status.android) return null;
  return [status.iosReason, status.androidReason].filter(Boolean).join(". ");
}

/**
 * The Simulator panel: an iOS Simulator or Android emulator on this computer
 * or a paired one, streamed live. A click taps, a held click long-presses, a
 * drag swipes, the wheel scrolls and keys type into the focused field.
 */
export function SimulatorPanel() {
  const selectedId = useApp((s) => s.selectedId);
  const machines = useScopeMachines().filter((machine) => machine.online);
  const chosenHost = useSimulators((s) => s.host);
  const chosenDevice = useSimulators((s) => s.deviceId);
  const threadHost = selectedId ? splitThreadKey(selectedId).host : LOCAL_HOST;
  const host = machines.some((m) => m.host === chosenHost) ? (chosenHost ?? LOCAL_HOST) : threadHost;
  const machine = useSimulators((s) => s.byHost[host]);
  const devices = machine?.devices ?? [];
  const device = devices.find((d) => d.id === chosenDevice) ?? devices.find((d) => d.booted) ?? null;
  const key = device ? screenKey(host, device.id) : "";
  const screen = useSimulators((s) => (key ? s.screens[key] : undefined));
  const busy = useSimulators((s) => (key ? s.busy[key] : undefined));
  const imgRef = useRef<HTMLImageElement>(null);
  const press = useRef<{ at: ScreenPoint; time: number } | null>(null);
  const lastWheel = useRef(0);

  useEffect(() => {
    void refreshSimulators(host);
  }, [host]);

  const streamId = device?.booted ? device.id : null;
  useEffect(() => {
    if (!streamId) return;
    void setSimulatorStream(host, streamId, true);
    return () => {
      void setSimulatorStream(host, streamId, false);
    };
  }, [host, streamId]);

  const send = (input: SimulatorInput) => {
    if (device?.booted) void sendSimulatorInput(host, device.id, input);
  };

  const pointAt = (e: { clientX: number; clientY: number }) => {
    const rect = imgRef.current?.getBoundingClientRect();
    return rect ? screenFraction(e.clientX, e.clientY, rect) : null;
  };

  const onPointerDown = (e: PointerEvent<HTMLImageElement>) => {
    if (e.button !== 0) return;
    const at = pointAt(e);
    if (!at) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.parentElement?.focus();
    press.current = { at, time: performance.now() };
  };

  const onPointerUp = (e: PointerEvent<HTMLImageElement>) => {
    const started = press.current;
    press.current = null;
    const to = pointAt(e);
    if (!started || !to) return;
    send(gestureFor(started.at, to, performance.now() - started.time));
  };

  const onWheel = (e: WheelEvent<HTMLImageElement>) => {
    const now = performance.now();
    if (now - lastWheel.current < WHEEL_SWIPE_MS || Math.abs(e.deltaY) < 4) return;
    lastWheel.current = now;
    const at = pointAt(e);
    if (!at) return;
    const reach = e.deltaY > 0 ? -0.3 : 0.3;
    send({ action: "swipe", x: at.x, y: 0.5, endX: at.x, endY: 0.5 + reach, durationMs: 200 });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const input = keyInputFor(e);
    if (!input) return;
    e.preventDefault();
    send(input);
  };

  const machineOptions = machines.map((m) => ({ value: m.host || "local", label: m.name }));
  const deviceOptions = devices.map((d) => ({ value: d.id, label: deviceLabel(d) }));
  const unavailable = machine ? unavailableText(machine) : null;
  const needsAxe = device?.platform === "ios" && machine?.status && !machine.status.axe;
  const android = device?.platform === "android";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
      <div className="flex items-center gap-1.5">
        {machineOptions.length > 1 && (
          <Select
            label="Machine"
            size="sm"
            value={host || "local"}
            options={machineOptions}
            onChange={(value) => chooseSimulator(value === "local" ? LOCAL_HOST : value, null)}
            className="max-w-[40%]"
          />
        )}
        <Select
          label="Device"
          size="sm"
          value={device?.id ?? ""}
          options={deviceOptions}
          disabled={deviceOptions.length === 0}
          onChange={(value) => chooseSimulator(host, value)}
          className="min-w-0 flex-1"
        />
        <Tooltip label="List devices again">
          <button
            type="button"
            aria-label="List devices again"
            onClick={() => void refreshSimulators(host)}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-fill hover:text-fg"
          >
            {machine?.loading ? <Spinner size={12} /> : <RotateCw size={13} />}
          </button>
        </Tooltip>
      </div>

      {machine?.error && !unavailable && <Callout>{machine.error}</Callout>}
      {screen?.error && <Callout>{screen.error}</Callout>}
      {needsAxe && (
        <Callout
          tone="warning"
          action={
            <Pill size="sm" onClick={() => void copyText(machine.status?.axeInstall ?? "")}>
              <Copy size={12} />
              <span>Copy</span>
            </Pill>
          }
        >
          Taps and typing on iOS need AXe on this machine: {machine.status?.axeInstall}
        </Callout>
      )}

      {unavailable ? (
        <Empty title="No simulators here" text={unavailable} />
      ) : !device ? (
        <Empty
          title={machine?.loading ? "Looking for devices…" : "No devices"}
          text="Create an iOS Simulator in Xcode or an Android virtual device in Android Studio, then list devices again."
        />
      ) : !device.booted ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 rounded-lg bg-fill-subtle p-4 text-center">
          <Smartphone size={18} className="text-fg-muted" />
          <p className="font-medium text-callout text-fg">{device.name} is off</p>
          <Pill size="sm" prominent disabled={!!busy} onClick={() => void bootSimulator(host, device.id)}>
            {busy ? <Spinner size={12} /> : <Play size={12} />}
            <span>{busy === "booting" ? "Starting…" : "Start"}</span>
          </Pill>
        </div>
      ) : (
        <>
          <div
            tabIndex={-1}
            role="application"
            aria-label={`${device.name} screen`}
            onKeyDown={onKeyDown}
            className="flex min-h-0 flex-1 items-center justify-center outline-none"
          >
            {screen?.frame ? (
              <img
                ref={imgRef}
                src={`data:${screen.frame.mimeType};base64,${screen.frame.data}`}
                alt={`${device.name} screen`}
                draggable={false}
                onPointerDown={onPointerDown}
                onPointerUp={onPointerUp}
                onPointerCancel={() => {
                  press.current = null;
                }}
                onWheel={onWheel}
                style={{ aspectRatio: `${screen.frame.width} / ${screen.frame.height}` }}
                className={cx(
                  "max-h-full max-w-full cursor-pointer object-contain shadow-1 select-none",
                  android ? "rounded-2xl" : "rounded-3xl",
                )}
              />
            ) : (
              <Spinner size={16} />
            )}
          </div>
          <div className="flex items-center justify-center gap-1">
            {android && (
              <DeviceButton label="Back" onClick={() => send({ action: "button", button: "back" })}>
                <ArrowLeft size={14} />
              </DeviceButton>
            )}
            <DeviceButton label="Home" onClick={() => send({ action: "button", button: "home" })}>
              <House size={14} />
            </DeviceButton>
            {android && (
              <DeviceButton label="Recent apps" onClick={() => send({ action: "button", button: "recents" })}>
                <Layers size={14} />
              </DeviceButton>
            )}
            <DeviceButton label="Lock" onClick={() => send({ action: "button", button: "lock" })}>
              <Lock size={14} />
            </DeviceButton>
            {!device.physical && (
              <DeviceButton
                label={busy === "stopping" ? "Shutting down…" : "Shut down"}
                disabled={!!busy}
                onClick={() => void shutdownSimulator(host, device.id)}
              >
                {busy === "stopping" ? <Spinner size={12} /> : <SquareStop size={14} />}
              </DeviceButton>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function DeviceButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip label={label}>
      <button
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className="flex size-8 items-center justify-center rounded-md text-fg-muted hover:bg-fill hover:text-fg disabled:opacity-40"
      >
        {children}
      </button>
    </Tooltip>
  );
}

function Empty({ title, text }: { title: string; text: string }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded-lg bg-fill-subtle p-4 text-center">
      <Smartphone size={18} className="text-fg-muted" />
      <p className="font-medium text-callout text-fg">{title}</p>
      <p className="max-w-xs text-caption text-fg-muted">{text}</p>
    </div>
  );
}
