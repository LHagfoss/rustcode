import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  type WheelEvent,
} from "react";
import { observeSize } from "../lib/resize";
import {
  type SimulatorDevice,
  type SimulatorFrame,
  type SimulatorInput,
  sendSimulatorInput,
  setSimulatorStream,
  shutdownSimulator,
} from "../state/simulators";
import { House, Layers, Lock } from "./icons";
import { ArrowLeft, Download, List, SquareStop } from "./iconsExtra";
import { ChromeButton, Spinner } from "./primitives";
import { fitPhone, gestureFor, keyInputFor, type ScreenPoint, screenFraction } from "./simulatorGestures";

/** Wheel scrolling turns into one swipe at most this often. */
const WHEEL_SWIPE_MS = 350;
/** Room the floating control rail keeps on the right. */
const RAIL_WIDTH = 56;
const MARGIN = 24;

function saveFrame(device: SimulatorDevice, frame: SimulatorFrame): void {
  const link = document.createElement("a");
  link.href = `data:${frame.mimeType};base64,${frame.data}`;
  link.download = `${device.name.replace(/[^a-z0-9-]/gi, "-")}-${Date.now()}.jpg`;
  document.body.append(link);
  link.click();
  link.remove();
}

/**
 * A running device's live screen in a phone frame sized to the panel, with a
 * floating rail of the device's buttons. A click taps, a held click
 * long-presses, a drag swipes, the wheel scrolls and keys type into the focused field.
 */
export function SimulatorScreen({
  host,
  device,
  frame,
  busy,
  onShowDevices,
}: {
  host: string;
  device: SimulatorDevice;
  frame: SimulatorFrame | null;
  busy: "booting" | "stopping" | undefined;
  onShowDevices: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const screenRef = useRef<HTMLImageElement>(null);
  const press = useRef<{ at: ScreenPoint; time: number } | null>(null);
  const lastWheel = useRef(0);
  const [box, setBox] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setBox({ width: el.clientWidth, height: el.clientHeight });
    measure();
    return observeSize(el, measure);
  }, []);

  useEffect(() => {
    void setSimulatorStream(host, device.id, true);
    return () => {
      void setSimulatorStream(host, device.id, false);
    };
  }, [host, device.id]);

  const send = (input: SimulatorInput) => void sendSimulatorInput(host, device.id, input);
  const android = device.platform === "android";
  const fit = frame
    ? fitPhone(
        box.width - RAIL_WIDTH - MARGIN * 2,
        box.height - MARGIN * 2,
        frame.width,
        frame.height,
        device.platform,
      )
    : null;

  const pointAt = (e: { clientX: number; clientY: number }) => {
    const rect = screenRef.current?.getBoundingClientRect();
    return rect ? screenFraction(e.clientX, e.clientY, rect) : null;
  };

  const onPointerDown = (e: PointerEvent<HTMLImageElement>) => {
    if (e.button !== 0) return;
    const at = pointAt(e);
    if (!at) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    boxRef.current?.focus();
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

  return (
    <div
      ref={boxRef}
      tabIndex={-1}
      role="application"
      aria-label={`${device.name} screen`}
      onKeyDown={onKeyDown}
      className="relative flex min-h-0 flex-1 items-center justify-center outline-none"
      style={{ paddingRight: RAIL_WIDTH }}
    >
      {frame && fit ? (
        <div
          className="bg-fill-strong shadow-2"
          style={{ width: fit.width, height: fit.height, padding: fit.bezel, borderRadius: fit.radius }}
        >
          <img
            ref={screenRef}
            src={`data:${frame.mimeType};base64,${frame.data}`}
            alt={`${device.name} screen`}
            draggable={false}
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
            onPointerCancel={() => {
              press.current = null;
            }}
            onWheel={onWheel}
            style={{ borderRadius: fit.screenRadius }}
            className="block size-full cursor-pointer object-fill select-none"
          />
        </div>
      ) : (
        <div className="flex flex-col items-center gap-2 text-caption text-fg-muted">
          <Spinner size={14} />
          <span>Connecting to the screen…</span>
        </div>
      )}
      <aside
        aria-label="Device controls"
        className="pointer-events-none absolute inset-y-0 right-0 flex w-14 flex-col items-center justify-center pr-2"
      >
        <div className="elevated pointer-events-auto flex flex-col items-center gap-1 rounded-full p-1">
          {android && (
            <RailButton label="Back" onClick={() => send({ action: "button", button: "back" })}>
              <ArrowLeft size={14} />
            </RailButton>
          )}
          <RailButton label="Home" onClick={() => send({ action: "button", button: "home" })}>
            <House size={14} />
          </RailButton>
          {android && (
            <RailButton label="Recent apps" onClick={() => send({ action: "button", button: "recents" })}>
              <Layers size={14} />
            </RailButton>
          )}
          <RailButton label="Lock" onClick={() => send({ action: "button", button: "lock" })}>
            <Lock size={14} />
          </RailButton>
          <div aria-hidden className="my-1 h-px w-4 bg-separator" />
          <RailButton
            label="Save screenshot"
            disabled={!frame}
            onClick={() => frame && saveFrame(device, frame)}
          >
            <Download size={14} />
          </RailButton>
          <RailButton label="All devices" onClick={onShowDevices}>
            <List size={14} />
          </RailButton>
          {!device.physical && (
            <RailButton
              label={busy === "stopping" ? "Shutting down…" : "Shut down"}
              disabled={!!busy}
              onClick={() => void shutdownSimulator(host, device.id).then(onShowDevices)}
            >
              {busy === "stopping" ? <Spinner size={12} /> : <SquareStop size={14} />}
            </RailButton>
          )}
        </div>
      </aside>
    </div>
  );
}

function RailButton({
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
    <ChromeButton label={label} disabled={disabled} onClick={onClick} className="rounded-full">
      {children}
    </ChromeButton>
  );
}
