// The Harnesses group when the page edits another machine, or all of them
// (docs/desktop.md › Settings on one machine or all). One compact row per
// harness, with the switch on each connected machine; where they disagree the
// row says Mixed and the switch, like every other server setting, writes the
// chosen value to all of them. Sign-in, accounts, Check and Remove stay on the
// machine itself, so they are absent here.

import { useMemo } from "react";
import type { Harness } from "../acp/types";
import { harnessToggleKey, useHarnessToggles } from "../state/harnessToggles";
import { failureSummary, runOnMachines } from "../state/settingsRegistry";
import {
  loadMachineHarness,
  type ScopeMachine,
  useMachineHarnessList,
  writeHarnessEnabled,
} from "../state/settingsScope";
import { toast } from "../state/store";
import { HarnessCards } from "./HarnessCards";
import { HarnessIcon } from "./HarnessIcon";
import { cx, Switch, Tooltip } from "./primitives";
import { MixedChip } from "./SettingsScope";
import { Action, Row } from "./settingsKit";

export function ScopedHarnessList({ targets, writes }: { targets: ScopeMachine[]; writes: ScopeMachine[] }) {
  const snapshots = useMachineHarnessList(targets.map((machine) => machine.host));
  const pending = useHarnessToggles((state) => state.pending);
  const rows = useMemo(() => {
    const byId = new Map<string, { harness: Harness; byHost: Map<string, Harness> }>();
    for (const entry of snapshots) {
      for (const harness of entry.snapshot?.harnesses ?? []) {
        const row = byId.get(harness.id) ?? { harness, byHost: new Map<string, Harness>() };
        const toggle = pending[harnessToggleKey(entry.host, harness.id)];
        row.byHost.set(entry.host, toggle ? { ...harness, enabled: toggle.value } : harness);
        byId.set(harness.id, row);
      }
    }
    return [...byId.values()];
  }, [snapshots, pending]);
  if (snapshots.every((entry) => !entry.snapshot && !entry.loading && !entry.error)) {
    return <Row title="No harnesses read" subtitle="The machine did not answer." />;
  }
  const reading = snapshots.some((entry) => entry.loading);
  // A machine that did not answer is told apart, with its own Retry, and the
  // others stay usable.
  const failed = snapshots.filter((entry) => entry.error && !entry.snapshot);
  const nameOf = (host: string) => targets.find((machine) => machine.host === host)?.name ?? "That machine";
  return (
    <HarnessCards harnesses={rows.map((row) => row.harness)}>
      {(visible, hide) => (
        <>
          {failed.map((entry) => (
            <Row
              key={`error-${entry.host}`}
              title={`Could not read ${nameOf(entry.host)}'s harnesses`}
              subtitle={entry.error}
              badge={
                <Action
                  quiet
                  size="sm"
                  disabled={entry.loading}
                  onClick={() => void loadMachineHarness(entry.host)}
                >
                  {entry.loading ? "Retrying…" : "Retry"}
                </Action>
              }
            />
          ))}
          {rows
            .filter((row) => visible.includes(row.harness))
            .map(({ harness, byHost }) => {
              const online = targets.filter((machine) => machine.online);
              const values = online.map((machine) => byHost.get(machine.host)?.enabled);
              const known = values.filter((value) => value !== undefined);
              const mixed = known.length > 1 && known.some((value) => value !== known[0]);
              const checked = mixed ? values.some(Boolean) : (known[0] ?? false);
              const offline = targets.some((machine) => !machine.online && !byHost.has(machine.host));
              const toggle = async (enabled: boolean) => {
                const result = await runOnMachines(writes, (machine) =>
                  writeHarnessEnabled(machine.host, harness.id, enabled),
                );
                if (result.failures.length) toast(failureSummary(result), "error");
              };
              return (
                <div key={harness.id} className="flex min-w-0 items-center gap-3 rounded-xl bg-surface p-4">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-fill">
                    <HarnessIcon id={harness.id} name={harness.name} size={16} />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-semibold text-body">{harness.name}</span>
                      {mixed && <MixedChip breakdown={breakdown(targets, byHost)} />}
                    </div>
                    {/* Mixed says it in the chip, whose hover card lists each machine. */}
                    {!mixed && (
                      <div className="flex min-w-0 items-center gap-1.5 text-caption text-fg-muted">
                        {!reading && !offline && (
                          <span
                            className={cx(
                              "inline-block size-[7px] shrink-0 rounded-full",
                              checked ? "bg-success" : "bg-fg-faint",
                            )}
                          />
                        )}
                        <span className="truncate">
                          {reading
                            ? "Reading…"
                            : offline
                              ? "An offline machine keeps its value"
                              : checked
                                ? "On"
                                : "Off"}
                        </span>
                      </div>
                    )}
                  </div>
                  {hide(harness, { iconOnly: true })}
                  <Tooltip label={writes.length === 0 ? "No connected machine to change" : undefined}>
                    <span>
                      <Switch
                        label={`Use ${harness.name}`}
                        checked={checked}
                        disabled={writes.length === 0}
                        onChange={(value) => void toggle(value)}
                      />
                    </span>
                  </Tooltip>
                </div>
              );
            })}
        </>
      )}
    </HarnessCards>
  );
}

function breakdown(targets: ScopeMachine[], byHost: Map<string, Harness>) {
  return targets.map((machine) => ({
    host: machine.host,
    name: machine.name,
    online: machine.online,
    value: byHost.get(machine.host)?.enabled,
    label: machine.online ? (byHost.get(machine.host)?.enabled ? "On" : "Off") : "offline, keeps its value",
  }));
}
