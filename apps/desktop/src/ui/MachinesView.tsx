/**
 * Machines, beside Jobs in the sidebar: every machine this app reaches in a grid or a list, each with its
 * live CPU, memory, network and disk (state/machineStats.ts), route summary, and quick actions
 * (New thread, Reconnect, Update, Add machine, and Machine settings).
 */

import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { currentPlatform } from "../lib/platform";
import { hasShell } from "../lib/shell";
import { useClock } from "../lib/useNow";
import { lastMachineStats } from "../state/machineStats";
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
  routeLabel,
  selfName,
  setAddMachineOpen,
  threadCount,
  threadLabel,
  useLocalIdentity,
  useMachines,
} from "../state/machines";
import { MACHINE_METRICS, sortMachines, useMachinesDisplay } from "../state/machinesDisplay";
import {
  updateAction,
  updateMachine,
  updateMachines,
  updateRunning,
  useMachineUpdates,
} from "../state/machineUpdate";
import { useMachineHarness } from "../state/settingsScope";
import { openMachineSettings, openSettings, startNewThread, useApp } from "../state/store";
import { isLoaded } from "../state/thread";
import { AddMachineDialog } from "./AddMachineDialog";
import { HarnessIcon } from "./HarnessIcon";
import { Settings, SquarePen } from "./icons";
import { DeviceGlyphIcon } from "./MachineGlyph";
import {
  CardMetrics,
  ListMetrics,
  type MachineColumn,
  MachineWarningChip,
  machineColumns,
} from "./MachineMetrics";
import { MachineStatsPopover } from "./MachineStatsCard";
import { MachinesViewMenu } from "./MachinesViewMenu";
import { ViewHeader } from "./MainHeader";
import {
  connectionAdvice,
  machineOutdated,
  machineRecovery,
  machineRoute,
  machineStatus,
  recoveryLabel,
  updatingStatus,
} from "./machineLabels";
import { ChromeButton, cx, MenuSearchField, Spinner, Tooltip } from "./primitives";
import { Action, Chip } from "./settingsKit";

import { useMachineListRefresh } from "./useMachineListRefresh";

const GRID =
  "grid-cols-2 gap-3 @min-[30rem]:grid-cols-3 @min-[56rem]:grid-cols-(--machine-columns) @min-[56rem]:items-center @min-[56rem]:gap-4";

const gridStyle = (columns: MachineColumn[]) =>
  ({
    "--machine-columns": ["minmax(0,1.6fr)", ...columns.map((column) => column.width), "max-content"].join(
      " ",
    ),
  }) as CSSProperties;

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

interface MachineLineProps {
  host: string;
  name: string;
  glyph: ReactNode;
  online: boolean;
  canStartThread?: boolean;
  version: string | null;
  status: ReactNode;
  meta?: string;
  offlineDetail?: string;
  actions?: ReactNode;
  settingsId: string;
}

function MachineActions({
  host,
  name,
  online,
  canStartThread,
  actions,
  settingsId,
}: Pick<MachineLineProps, "host" | "name" | "online" | "canStartThread" | "actions" | "settingsId">) {
  return (
    <>
      {actions}
      {online && canStartThread && (
        <ChromeButton
          label={`New thread on ${name}`}
          tooltip={`New thread on ${name}`}
          className="bg-fill-subtle"
          onClick={() => startNewThread(undefined, host)}
        >
          <SquarePen size={14} />
        </ChromeButton>
      )}
      <ChromeButton
        label={`Settings for ${name}`}
        tooltip="Machine settings"
        className="bg-fill-subtle"
        onClick={() => openMachineSettings(settingsId)}
      >
        <Settings size={14} />
      </ChromeButton>
    </>
  );
}

/** The machine's name, which opens its live stats; `cover` makes the whole card open them. */
function MachineTitle({
  host,
  name,
  glyph,
  online,
  cover,
}: Pick<MachineLineProps, "host" | "name" | "glyph" | "online"> & { cover?: boolean }) {
  if (!online) {
    return (
      <span className="flex min-w-0 max-w-full items-center gap-2 font-medium text-callout text-fg-muted">
        {glyph}
        <span className="truncate">{name}</span>
      </span>
    );
  }
  return (
    <MachineStatsPopover
      host={host}
      name={name}
      tip={cover ? undefined : "Live stats"}
      trigger={
        <button
          type="button"
          className={cx(
            "flex min-w-0 max-w-full items-center gap-2 font-medium text-callout text-fg",
            cover
              ? "after:absolute after:inset-0 after:rounded-xl"
              : "underline-offset-4 hover:underline focus-visible:underline",
          )}
        >
          {glyph}
          <span className="truncate">{name}</span>
        </button>
      }
    />
  );
}

function MachineLine(props: MachineLineProps) {
  return useMachinesDisplay().layout === "grid" ? <MachineCard {...props} /> : <MachineRow {...props} />;
}

function MachineCard(props: MachineLineProps) {
  const { host, online, version, status, meta, offlineDetail } = props;
  const { meter, shown } = useMachinesDisplay();
  const metrics = MACHINE_METRICS.map((metric) => metric.value).filter((metric) => shown.has(metric));
  return (
    <li className="@container relative flex min-w-0 flex-col rounded-xl bg-surface hover:bg-surface-2 focus-within:bg-surface-2">
      <div className="flex min-w-0 items-center justify-between gap-2 px-4 pt-3 pb-1 @max-[20rem]:flex-wrap">
        <MachineTitle {...props} cover />
        <div className="relative flex shrink-0 items-center gap-1.5">
          <MachineActions {...props} />
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-1 px-4 pb-3">
        <div className="relative flex min-h-5 w-fit max-w-full flex-wrap items-center gap-1.5">
          {status}
          {online && <MachineWarningChip host={host} />}
          {online && <HarnessMarks host={host} />}
        </div>
        {meta && <span className="truncate text-caption text-fg-muted tabular">{meta}</span>}
      </div>
      {online ? (
        metrics.length > 0 && (
          <div className="rule-t px-4 py-3">
            <CardMetrics host={host} version={version} meter={meter} metrics={metrics} />
          </div>
        )
      ) : (
        <div className="rule-t px-4 py-3 text-caption text-fg-muted">{offlineDetail}</div>
      )}
    </li>
  );
}

function MachineRow(props: MachineLineProps) {
  const { host, online, version, status, meta, offlineDetail } = props;
  const { meter, shown } = useMachinesDisplay();
  const columns = machineColumns(shown);
  return (
    <li
      className={cx(
        "grid items-center px-4 py-2.5 hover:bg-fill-subtle focus-within:bg-fill-subtle",
        columns.length
          ? GRID
          : "grid-cols-1 gap-2 @min-[26rem]:grid-cols-[minmax(0,1fr)_auto] @min-[26rem]:gap-3",
      )}
      style={gridStyle(columns)}
    >
      <div
        className={cx(
          "flex min-w-0 flex-col items-start gap-1",
          columns.length > 0 && "col-span-full @min-[56rem]:col-span-1",
        )}
      >
        <MachineTitle {...props} />
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 pl-6">
          {status}
          {online && <MachineWarningChip host={host} />}
          {online && <HarnessMarks host={host} />}
          {meta && <span className="truncate text-caption text-fg-muted tabular">{meta}</span>}
          {!online && offlineDetail && (
            <span className="break-words text-caption text-fg-muted">{offlineDetail}</span>
          )}
        </div>
      </div>
      {online && columns.length > 0 && (
        <ListMetrics host={host} version={version} meter={meter} columns={columns} />
      )}
      <div
        className={cx(
          "flex shrink-0 items-center justify-end gap-1.5",
          columns.length > 0 && "col-span-full @min-[56rem]:col-[-2/-1]",
        )}
      >
        <MachineActions {...props} />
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
  const { action, spinning } = updateAction(update);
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
      version={machine.version}
      settingsId={machine.id}
      meta={online ? peerMeta(machine, count) : threadLabel(count)}
      offlineDetail={[offlineFacts.join(" · "), !updating && connectionAdvice(machine)]
        .filter(Boolean)
        .join(" · ")}
      status={
        <>
          <Chip tone={status.tone}>{status.label}</Chip>
          {outdated && !updating && <Chip tone="warn">Outdated</Chip>}
        </>
      }
      actions={
        <>
          {(outdated || updating) && online && (
            <Action size="sm" disabled={updating} onClick={() => void updateMachine(machine)}>
              {spinning ? <Spinner size={10} /> : null}
              {action}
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
  const error = useMachines((s) => s.error);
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
  const now = useClock(5_000);
  const [query, setQuery] = useState("");
  const display = useMachinesDisplay();
  const platform = currentPlatform();

  useEffect(() => {
    void localAppVersion().then(setLocalVersion);
  }, []);

  useMachineListRefresh();

  const online =
    machines.filter((machine) => machine.state === "connected").length + (engine === "ready" ? 1 : 0);
  const total = machines.length + 1;
  const outdated = machines.filter(
    (machine) =>
      machine.state === "connected" &&
      machineOutdated(machine.version, localVersion) &&
      !updateRunning(updates[machine.id]?.update),
  );
  const entries = sortMachines(
    [
      {
        local: true,
        machine: null,
        online: engine === "ready",
        name: selfName(),
        stats: lastMachineStats(""),
      },
      ...machines.map((machine) => ({
        local: false,
        machine,
        online: machine.state === "connected",
        name: machineName(machine),
        stats: lastMachineStats(machine.id),
      })),
    ],
    display.sort,
  );
  const needle = query.trim().toLowerCase();
  const searchable = entries.length > 4 || needle !== "";
  const available = display.hideOffline ? entries.filter((entry) => entry.online) : entries;
  const offlineHidden = entries.length - available.length;
  const listed = available.filter((entry) => entry.name.toLowerCase().includes(needle));
  const columns = machineColumns(display.shown);
  const grid = display.layout === "grid";
  const items = (
    <>
      {listed.map(({ machine, name }) =>
        machine ? (
          <PeerLine
            key={machine.id}
            machine={machine}
            count={threadCount(machine, counts)}
            now={now}
            local={localVersion}
          />
        ) : (
          <MachineLine
            key={LOCAL_MACHINE_ID}
            host=""
            name={name}
            glyph={
              <DeviceGlyphIcon
                glyph={local.icon ?? platformIcon(platform === "mac" ? "macos" : platform)}
                tint={local.tint}
                size={16}
              />
            }
            online={engine === "ready"}
            canStartThread
            version={localVersion}
            settingsId={LOCAL_MACHINE_ID}
            meta={localOpenThreads > 0 ? threadLabel(localOpenThreads) : undefined}
            status={
              <>
                <Chip tone={engine === "ready" ? "ok" : "warn"}>
                  {engine === "ready" ? "Online" : engine === "connecting" ? "Connecting" : "Offline"}
                </Chip>
                <span className="text-caption text-fg-muted">This computer</span>
              </>
            }
            actions={
              hasShell() && (
                <Action size="sm" onClick={() => openSettings("remote")}>
                  Share this computer
                </Action>
              )
            }
          />
        ),
      )}
      {machines.length === 0 && (
        <li
          className={cx(
            "flex flex-wrap items-center justify-between gap-3 px-4 py-4",
            grid && "rounded-xl bg-surface",
          )}
        >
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
    </>
  );

  return (
    <main className="flex min-h-0 flex-1 flex-col" aria-label="Machines" data-focus-area="main">
      <ViewHeader />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-3 px-6 pt-2 pb-8">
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
              {searchable && (
                <MenuSearchField
                  size="sm"
                  value={query}
                  onChange={setQuery}
                  placeholder="Filter"
                  label="Filter machines"
                  onClear={query ? () => setQuery("") : undefined}
                  className="w-44"
                />
              )}
              <MachinesViewMenu display={display} />
              <Action size="sm" quiet onClick={() => openSettings("machines")}>
                Map & sync
              </Action>
              {hasShell() && (
                <Action size="sm" prominent onClick={() => setAddMachineOpen(true)}>
                  Add machine
                </Action>
              )}
            </div>
          </div>
          {error && (
            <p role="alert" className="text-callout text-warning">
              Could not refresh machines. Check the connection and reopen Machines.
            </p>
          )}
          {grid ? (
            <ul className="grid items-start grid-cols-[repeat(auto-fill,minmax(min(100%,21rem),1fr))] gap-3">
              {items}
            </ul>
          ) : (
            <div className="@container overflow-hidden rounded-xl bg-surface">
              {columns.length > 0 && (
                <div
                  className={`${GRID} rule-b hidden px-4 py-3 font-medium text-caption text-fg-muted @min-[56rem]:grid`}
                  style={gridStyle(columns)}
                >
                  <span>Machine</span>
                  {columns.map((column) => (
                    <span key={column.label}>{column.label}</span>
                  ))}
                  <span />
                </div>
              )}
              <ul className="rule-rows">{items}</ul>
            </div>
          )}
          {needle && listed.length === 0 && (
            <p className="text-callout text-fg-muted">No machine is named “{query.trim()}”.</p>
          )}
          {offlineHidden > 0 && (
            <div className="flex items-center gap-2 text-caption text-fg-muted">
              {offlineHidden} offline {offlineHidden === 1 ? "machine" : "machines"} hidden
              <Action size="sm" quiet onClick={() => display.setHideOffline(false)}>
                Show
              </Action>
            </div>
          )}
        </div>
      </div>
      {!settingsOpen && hasShell() && (
        <AddMachineDialog open={addOpen} onOpenChange={setAddMachineOpen} local={localVersion} />
      )}
    </main>
  );
}
