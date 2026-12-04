/**
 * Machines, beside Jobs in the sidebar: every machine this app reaches in one list, each with its
 * live CPU, memory, network and disk (state/machineStats.ts), route summary, and quick actions
 * (New thread, Reconnect, Update, Add machine, and Machine settings).
 */

import { type ReactNode, useEffect, useState } from "react";
import { currentPlatform } from "../lib/platform";
import { hasMachines, hasShell } from "../lib/shell";
import { formatBytes, formatUptime, useMachineStats } from "../state/machineStats";
import {
  askMachine,
  LOCAL_MACHINE_ID,
  lastSeen,
  localAppVersion,
  type Machine,
  machineGlyph,
  machineName,
  machineReconnecting,
  machineTint,
  platformIcon,
  reconnectMachine,
  refreshMachines,
  routeLabel,
  selfName,
  setAddMachineOpen,
  threadCount,
  threadLabel,
  useLocalIdentity,
  useMachines,
} from "../state/machines";
import { updateMachine, updateMachines, updateRunning, useMachineUpdates } from "../state/machineUpdate";
import { useMachineHarness } from "../state/settingsScope";
import { openMachineSettings, openSettings, startNewThread, useApp } from "../state/store";
import { isLoaded } from "../state/thread";
import { AddMachineDialog } from "./AddMachineDialog";
import { HarnessIcon } from "./HarnessIcon";
import { Settings, SquarePen } from "./icons";
import { DeviceGlyphIcon } from "./MachineGlyph";
import { MachineStatsPopover, Spark } from "./MachineStatsCard";
import { ViewHeader } from "./MainHeader";
import {
  machineOutdated,
  machineRecovery,
  machineRoute,
  machineStatus,
  recoveryLabel,
  updatingStatus,
} from "./machineLabels";
import { ChromeButton, Spinner, Tooltip } from "./primitives";
import { Action, Chip } from "./settingsKit";

/** How often the list asks the shell which machines are connected. */
const MACHINES_POLL_MS = 5000;
const NETWORK_FLOOR = 16 * 1024;
const GRID =
  "grid-cols-2 gap-3 @min-[30rem]:grid-cols-3 @min-[56rem]:grid-cols-[minmax(0,1.6fr)_minmax(0,0.85fr)_minmax(0,0.85fr)_minmax(0,1.25fr)_minmax(0,0.8fr)_minmax(0,0.75fr)_9.5rem] @min-[56rem]:items-center @min-[56rem]:gap-4";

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
  canStartThread,
  status,
  meta,
  offlineDetail,
  actions,
  settingsId,
}: {
  host: string;
  name: string;
  glyph: ReactNode;
  online: boolean;
  canStartThread?: boolean;
  status: ReactNode;
  meta?: string;
  offlineDetail?: string;
  actions?: ReactNode;
  settingsId: string;
}) {
  return (
    <li className={`${GRID} relative grid px-4 py-4 hover:bg-fill-subtle focus-within:bg-fill-subtle`}>
      <div className="col-span-full flex min-w-0 flex-col items-start gap-1 pe-20 @min-[56rem]:col-span-1 @min-[56rem]:pe-0">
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
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 pl-6">
          {status}
          {online && <HarnessMarks host={host} />}
        </div>
        {meta && <span className="max-w-full truncate pl-6 text-caption text-fg-faint tabular">{meta}</span>}
      </div>
      {online ? (
        <LiveCells host={host} />
      ) : (
        <div className="hidden min-w-0 truncate text-caption text-fg-faint @min-[56rem]:col-span-5 @min-[56rem]:block">
          {offlineDetail}
        </div>
      )}
      <div className="absolute end-3 top-3 flex shrink-0 items-center justify-end gap-1.5 @min-[56rem]:static">
        {actions}
        {online && canStartThread && (
          <ChromeButton
            label={`New thread on ${name}`}
            tooltip={`New thread on ${name}`}
            className="bg-fill-subtle shadow-control"
            onClick={() => startNewThread(undefined, host)}
          >
            <SquarePen size={14} />
          </ChromeButton>
        )}
        <ChromeButton
          label={`Settings for ${name}`}
          tooltip="Machine settings"
          className="bg-fill-subtle shadow-control"
          onClick={() => openMachineSettings(settingsId)}
        >
          <Settings size={14} />
        </ChromeButton>
      </div>
    </li>
  );
}

function peerMeta(machine: Machine, count: number | undefined): string {
  const route = machine.route ?? machine.routes[0];
  const parts = [
    route ? routeLabel(route) : undefined,
    machine.state === "connected" && machine.route?.probe?.latencyMs != null
      ? `${machine.route.probe.latencyMs} ms`
      : undefined,
    machine.paused ? "Paused" : undefined,
    threadLabel(count),
  ].filter(Boolean);
  return parts.join(" · ");
}

export function PeerLine({
  machine,
  count,
  now,
  local,
}: {
  machine: Machine;
  count: number | undefined;
  now: number;
  local: string | null;
}) {
  const update = useMachineUpdates((s) => s.byMachine[machine.id]?.update);
  const updating = updateRunning(update);
  const status = updatingStatus(update, machine.state) ?? machineStatus(machine, now);
  const online = machine.state === "connected";
  const outdated = machineOutdated(machine.version, local);
  const recovery = updating ? null : machineRecovery(machine);
  const canPair = hasShell();
  const name = machineName(machine);
  const address = machine.route?.address ?? machine.routes[0]?.address;
  const offlineFacts = [
    machineRoute(machine),
    machine.lastConnectedAt ? `Last seen ${lastSeen(machine.lastConnectedAt, now)}` : "Not reached yet",
    status.kind === "offline" && machineReconnecting(machine) ? "Retrying on its own" : undefined,
  ].filter(Boolean);

  return (
    <MachineLine
      host={machine.id}
      name={name}
      glyph={<DeviceGlyphIcon glyph={machineGlyph(machine)} tint={machineTint(machine)} size={16} />}
      online={online}
      canStartThread={!machine.paused}
      settingsId={machine.id}
      meta={online ? peerMeta(machine, count) : threadLabel(count)}
      offlineDetail={offlineFacts.join(" · ")}
      status={
        <>
          <Chip tone={status.tone}>{status.label}</Chip>
          {outdated && <Chip tone="warn">Outdated</Chip>}
          {!online && (
            <span className="truncate text-caption text-fg-muted @min-[56rem]:hidden">
              {machine.lastConnectedAt
                ? `Last seen ${lastSeen(machine.lastConnectedAt, now)}`
                : "Not reached yet"}
            </span>
          )}
        </>
      }
      actions={
        <>
          {(outdated || updating) && online && (
            <Action size="sm" disabled={updating} onClick={() => void updateMachine(machine)}>
              {updating ? <Spinner size={10} /> : null}
              {updating ? "Updating…" : update?.phase === "failed" ? "Retry" : "Update"}
            </Action>
          )}
          {recovery === "pair" ? (
            canPair && (
              <Action
                size="sm"
                prominent
                disabled={!address}
                onClick={() => {
                  if (!address) return;
                  void askMachine(address, name);
                  setAddMachineOpen(true);
                }}
              >
                Pair again
              </Action>
            )
          ) : recovery ? (
            <Action
              size="sm"
              prominent={machine.state === "stopped"}
              onClick={() => void reconnectMachine(machine)}
            >
              {status.kind === "connecting" ? "Retry now" : recoveryLabel(recovery)}
            </Action>
          ) : null}
        </>
      }
    />
  );
}

export function MachinesView() {
  const machines = useMachines((s) => s.machines);
  const counts = useMachines((s) => s.counts);
  const addOpen = useMachines((s) => s.addOpen);
  const updates = useMachineUpdates((s) => s.byMachine);
  const engine = useApp((s) => s.engine.phase);
  const settingsOpen = useApp((s) => s.settings !== null);
  const localOpenThreads = useApp(
    (s) => Object.values(s.threads).filter((thread) => isLoaded(thread)).length,
  );
  const local = useLocalIdentity();
  const [localVersion, setLocalVersion] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const platform = currentPlatform();

  useEffect(() => {
    void localAppVersion().then(setLocalVersion);
  }, []);

  useEffect(() => {
    if (!hasMachines()) return;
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
  const outdated = machines.filter(
    (machine) =>
      machine.state === "connected" &&
      machineOutdated(machine.version, localVersion) &&
      !updateRunning(updates[machine.id]?.update),
  );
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
          <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
            <div>
              <h1 className="font-semibold text-title tracking-tight text-fg">Machines</h1>
              <p className="mt-0.5 text-callout text-fg-muted tabular">
                {online} of {total} online
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {outdated.length > 1 && (
                <Action size="sm" onClick={() => updateMachines(outdated)}>
                  Update all ({outdated.length})
                </Action>
              )}
              <Action size="sm" quiet onClick={() => openSettings("machines")}>
                Manage
              </Action>
              {hasShell() && (
                <Action size="sm" prominent onClick={() => setAddMachineOpen(true)}>
                  Add machine
                </Action>
              )}
            </div>
          </div>
          <div className="@container overflow-hidden rounded-xl border border-border bg-surface">
            <div
              className={`${GRID} rule-b hidden px-4 py-3 font-medium text-caption text-fg-muted @min-[56rem]:grid`}
            >
              <span>Machine</span>
              <span>CPU</span>
              <span>Memory</span>
              <span>Network</span>
              <span>Disk</span>
              <span>Uptime</span>
              <span />
            </div>
            <ul className="rule-rows">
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
                canStartThread
                settingsId={LOCAL_MACHINE_ID}
                meta={localOpenThreads > 0 ? threadLabel(localOpenThreads) : undefined}
                status={<span className="shrink-0 text-caption text-fg-muted">This computer</span>}
              />
              {sorted.map((machine) => (
                <PeerLine
                  key={machine.id}
                  machine={machine}
                  count={threadCount(machine, counts)}
                  now={now}
                  local={localVersion}
                />
              ))}
              {machines.length === 0 && (
                <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
                  <div className="min-w-0">
                    <div className="font-medium text-callout text-fg">Connect another machine</div>
                    <div className="text-caption text-fg-muted">
                      Pair a Mac, Linux box, or VPS over connect code, SSH, or LAN to run threads there.
                    </div>
                  </div>
                  {hasShell() && (
                    <Action size="sm" onClick={() => setAddMachineOpen(true)}>
                      Add machine
                    </Action>
                  )}
                </li>
              )}
            </ul>
          </div>
        </div>
      </div>
      {!settingsOpen && hasShell() && (
        <AddMachineDialog open={addOpen} onOpenChange={setAddMachineOpen} local={localVersion} />
      )}
    </main>
  );
}
