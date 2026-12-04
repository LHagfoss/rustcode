/**
 * Machines, beside Jobs in the sidebar: every machine this app reaches in one list, each with its
 * live CPU, memory, network and disk (state/machineStats.ts). A row's name opens the full stats card;
 * its gear opens the machine's settings. Offline machines stay listed, dimmed, with when they were
 * last seen; adding and repairing machines stays in Settings › Machines.
 */

import { type ReactNode, useEffect, useState } from "react";
import { currentPlatform } from "../lib/platform";
import { hasShell } from "../lib/shell";
import { formatBytes, formatUptime, useMachineStats } from "../state/machineStats";
import {
  LOCAL_MACHINE_ID,
  lastSeen,
  type Machine,
  machineGlyph,
  machineName,
  machineTint,
  platformIcon,
  refreshMachines,
  selfName,
  useLocalIdentity,
  useMachines,
} from "../state/machines";
import { useMachineHarness } from "../state/settingsScope";
import { openMachineSettings, openSettings, useApp } from "../state/store";
import { HarnessIcon } from "./HarnessIcon";
import { Settings } from "./icons";
import { DeviceGlyphIcon } from "./MachineGlyph";
import { MachineStatsPopover, Spark } from "./MachineStatsCard";
import { ViewHeader } from "./MainHeader";
import { machineStatus } from "./machineLabels";
import { ChromeButton, Tooltip } from "./primitives";
import { Action, Chip } from "./settingsKit";

/** How often the list asks the shell which machines are connected. */
const MACHINES_POLL_MS = 5000;
const NETWORK_FLOOR = 16 * 1024;
const GRID =
  "grid-cols-2 gap-3 @min-[30rem]:grid-cols-3 @min-[56rem]:grid-cols-[minmax(0,1.4fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1.4fr)_minmax(0,0.9fr)_minmax(0,0.8fr)_auto] @min-[56rem]:items-center @min-[56rem]:gap-4";

const percent = (value: number) => (value < 10 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`);

function Cell({
  label,
  value,
  detail,
  children,
}: {
  label: string;
  value: string;
  detail?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="font-medium text-caption text-fg-muted @min-[56rem]:sr-only">{label}</span>
      <span className="text-callout text-fg tabular-nums">
        {value}
        {detail && <span className="text-fg-muted"> {detail}</span>}
      </span>
      {children}
    </div>
  );
}

function LiveCells({ host }: { host: string }) {
  const { stats, error } = useMachineStats(host);
  if (!stats) {
    return (
      <div className="col-span-full @min-[56rem]:col-span-5 text-caption text-fg-muted">
        {error ?? "Measuring…"}
      </div>
    );
  }
  const { latest } = stats;
  const memory = latest.memoryTotalBytes ? (100 * latest.memoryUsedBytes) / latest.memoryTotalBytes : 0;
  const disk = latest.diskTotalBytes ? (100 * latest.diskUsedBytes) / latest.diskTotalBytes : 0;
  const network = Math.max(NETWORK_FLOOR, ...stats.down);
  return (
    <>
      <Cell label="CPU" value={percent(latest.cpuPercent)} detail={`of ${latest.cores}`}>
        <Spark values={stats.cpu} max={100} tone="text-fg-muted" label="CPU use over the last minute" />
      </Cell>
      <Cell label="Memory" value={percent(memory)} detail={formatBytes(latest.memoryTotalBytes)}>
        <Spark values={stats.memory} max={100} tone="text-fg-muted" label="Memory use over the last minute" />
      </Cell>
      <Cell
        label="Network"
        value={`↓ ${formatBytes(stats.down.at(-1) ?? 0)}/s`}
        detail={`↑ ${formatBytes(stats.up.at(-1) ?? 0)}/s`}
      >
        <Spark
          values={stats.down}
          max={network}
          tone="text-accent"
          label="Download rate over the last minute"
        />
      </Cell>
      <Cell
        label="Disk"
        value={latest.diskTotalBytes ? percent(disk) : "—"}
        detail={formatBytes(latest.diskTotalBytes)}
      >
        <div className="flex h-6 items-end pb-0.5">
          <div className="h-1 w-full overflow-hidden rounded-full bg-fill">
            <div className="h-full rounded-full bg-fg-muted" style={{ width: `${Math.min(100, disk)}%` }} />
          </div>
        </div>
      </Cell>
      <Cell label="Uptime" value={formatUptime(latest.uptimeSecs)}>
        <span className="truncate text-caption text-fg-muted tabular-nums">
          load {latest.load[0].toFixed(2)}
        </span>
      </Cell>
    </>
  );
}

/** The harnesses a machine can run threads on now, as their marks only; one that needs a sign-in is drawn grey. */
function HarnessMarks({ host }: { host: string }) {
  const { snapshot } = useMachineHarness(host);
  const ready = (snapshot?.harnesses ?? []).filter((harness) => harness.enabled && harness.installed);
  if (!ready.length) return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {ready.map((harness) => (
        <Tooltip
          key={harness.id}
          label={harness.auth === "needs_login" ? `${harness.name} · needs sign-in` : harness.name}
        >
          <span className="inline-flex" role="img" aria-label={harness.name}>
            <HarnessIcon
              id={harness.id}
              name={harness.name}
              size={14}
              mono={harness.auth === "needs_login"}
            />
          </span>
        </Tooltip>
      ))}
    </span>
  );
}

function MachineLine({
  host,
  name,
  glyph,
  online,
  status,
  settingsId,
}: {
  host: string;
  name: string;
  glyph: ReactNode;
  online: boolean;
  status: ReactNode;
  settingsId: string;
}) {
  return (
    <li
      className={`${GRID} relative grid border-border-strong border-b px-4 py-4 last:border-b-0 hover:bg-fill-subtle focus-within:bg-fill-subtle`}
    >
      <div className="col-span-full flex min-w-0 flex-col items-start gap-1 pe-10 @min-[56rem]:col-span-1 @min-[56rem]:pe-0">
        {online ? (
          <MachineStatsPopover
            host={host}
            name={name}
            tip="Live stats"
            trigger={
              <button
                type="button"
                className="flex min-w-0 max-w-full items-center gap-2 font-medium text-callout text-fg underline-offset-4 hover:underline focus-visible:underline"
              >
                {glyph}
                <span className="truncate">{name}</span>
              </button>
            }
          />
        ) : (
          <span className="flex min-w-0 max-w-full items-center gap-2 font-medium text-callout text-fg-muted">
            {glyph}
            <span className="truncate">{name}</span>
          </span>
        )}
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 pl-6">
          {status}
          {online && <HarnessMarks host={host} />}
        </div>
      </div>
      {online ? (
        <LiveCells host={host} />
      ) : (
        <div className="hidden @min-[56rem]:col-span-5 @min-[56rem]:block" />
      )}
      <ChromeButton
        label={`Settings for ${name}`}
        tooltip="Machine settings"
        className="absolute end-3 top-3 border border-border-strong bg-fill-subtle @min-[56rem]:static"
        onClick={() => openMachineSettings(settingsId)}
      >
        <Settings size={14} />
      </ChromeButton>
    </li>
  );
}

function PeerLine({ machine, now }: { machine: Machine; now: number }) {
  const status = machineStatus(machine, now);
  const online = machine.state === "connected";
  return (
    <MachineLine
      host={machine.id}
      name={machineName(machine)}
      glyph={<DeviceGlyphIcon glyph={machineGlyph(machine)} tint={machineTint(machine)} size={16} />}
      online={online}
      settingsId={machine.id}
      status={
        <>
          <Chip tone={status.tone}>{status.label}</Chip>
          {!online && (
            <span className="truncate text-caption text-fg-muted">
              {machine.lastConnectedAt
                ? `Last seen ${lastSeen(machine.lastConnectedAt, now)}`
                : "Not reached yet"}
            </span>
          )}
        </>
      }
    />
  );
}

export function MachinesView() {
  const machines = useMachines((s) => s.machines);
  const engine = useApp((s) => s.engine.phase);
  const local = useLocalIdentity();
  const [now, setNow] = useState(() => Date.now());
  const platform = currentPlatform();

  useEffect(() => {
    if (!hasShell()) return;
    void refreshMachines();
    const timer = setInterval(() => {
      void refreshMachines();
      setNow(Date.now());
    }, MACHINES_POLL_MS);
    return () => clearInterval(timer);
  }, []);

  const online =
    machines.filter((machine) => machine.state === "connected").length + (engine === "ready" ? 1 : 0);
  const total = machines.length + 1;
  const sorted = [...machines].sort(
    (a, b) =>
      Number(b.state === "connected") - Number(a.state === "connected") ||
      machineName(a).localeCompare(machineName(b)),
  );

  return (
    <main className="flex min-h-0 flex-1 flex-col bg-bg" aria-label="Machines" data-focus-area="main">
      <ViewHeader />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-6 pt-2 pb-8">
          <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
            <h1 className="font-semibold text-title tracking-tight text-fg">Machines</h1>
            <div className="flex items-center gap-3">
              <p className="text-callout text-fg-muted">
                {online} of {total} online
              </p>
              <Action size="sm" onClick={() => openSettings("machines")}>
                Manage machines
              </Action>
            </div>
          </div>
          <div className="@container overflow-hidden rounded-xl border border-border-strong bg-surface">
            <div
              className={`${GRID} hidden border-border-strong border-b bg-fill-subtle px-4 py-3 font-medium text-caption text-fg-muted @min-[56rem]:grid`}
            >
              <span>Machine</span>
              <span>CPU</span>
              <span>Memory</span>
              <span>Network</span>
              <span>Disk</span>
              <span>Uptime</span>
              <span className="w-[30px]" />
            </div>
            <ul>
              <MachineLine
                host=""
                name={selfName()}
                glyph={
                  <DeviceGlyphIcon
                    glyph={local.icon ?? platformIcon(platform === "mac" ? "macos" : platform)}
                    tint={local.tint}
                    size={16}
                  />
                }
                online={engine === "ready"}
                settingsId={LOCAL_MACHINE_ID}
                status={<span className="shrink-0 text-caption text-fg-muted">This computer</span>}
              />
              {sorted.map((machine) => (
                <PeerLine key={machine.id} machine={machine} now={now} />
              ))}
            </ul>
          </div>
        </div>
      </div>
    </main>
  );
}
