import { useCallback, useEffect, useState } from "react";
import { machineRequest, type ScopeMachine, useScope } from "../state/settingsScope";
import { askConfirm, errorText } from "../state/store";
import { Switch } from "./primitives";
import { SettingsScopePill } from "./SettingsScope";
import { Action, Group, Row } from "./settingsKit";

type Plugin = { enabled: boolean; installed: boolean; supported: boolean; version: string };

function Design({ machine }: { machine: ScopeMachine }) {
  const [state, set] = useState<Plugin>();
  const [busy, setBusy] = useState("");
  const [error, fail] = useState("");
  const run = useCallback(
    async (action: string) => {
      setBusy(action);
      fail("");
      try {
        const answer = await machineRequest<{ plugins: Plugin[] }>(
          machine.host,
          "_rustcode/capabilities/plugin",
          { action, name: "3d-design" },
          1500000,
        );
        if (!answer.plugins[0]) throw new Error("Update RustCode on this machine to use plugins.");
        set(answer.plugins[0]);
      } catch (e) {
        fail(errorText(e));
      } finally {
        setBusy("");
      }
    },
    [machine.host],
  );
  useEffect(() => {
    void run("list");
  }, [run]);
  const confirm = (action: "enable" | "repair" | "remove") => {
    const remove = action === "remove";
    const target = machine.local ? "this machine" : machine.name;
    const verb = remove ? "Uninstall" : action === "repair" ? "Repair" : "Install";
    askConfirm({
      title: verb + " 3D Design?",
      message: remove
        ? "Your designs and version history stay on " + target + "."
        : "Download Open Maker " +
          state?.version +
          " from GitHub and set up Python and CAD libraries on " +
          target +
          ". Allow 2 GB of disk space. This enables CAD tools for threads on this machine.",
      action: verb,
      destructive: remove,
      run: () => void run(action),
    });
  };
  return (
    <Group title={machine.name}>
      <Row
        title="3D Design"
        subtitle="Create printable parts in chat, adjust dimensions and export STL, STEP or 3MF."
        status={
          error ||
          (busy
            ? ({
                list: "Checking installation…",
                disable: "Stopping…",
                remove: "Uninstalling…",
                repair: "Repairing…",
              }[busy] ?? "Setting up Open Maker and testing a part…")
            : state &&
              (!state.supported
                ? "Requires macOS, x64 Windows or x64 Linux."
                : "Open Maker " + state.version + (state.installed ? " · Installed" : " · 2 GB required")))
        }
      >
        {error && (
          <Action size="sm" onClick={() => void run("list")}>
            Refresh
          </Action>
        )}
        <Switch
          label="3D Design"
          checked={!!state?.enabled}
          disabled={!state?.supported || !!busy}
          onChange={(on) =>
            on && !state?.installed ? confirm("enable") : void run(on ? "enable" : "disable")
          }
        />
      </Row>
      {state?.installed && (
        <Row title="Installation" subtitle="Uninstalling keeps all designs and previous versions.">
          <Action size="sm" disabled={!!busy} onClick={() => confirm("repair")}>
            Repair
          </Action>
          <Action size="sm" disabled={!!busy} onClick={() => confirm("remove")}>
            Uninstall
          </Action>
        </Row>
      )}
    </Group>
  );
}
export default function PluginsPage() {
  const { targets } = useScope();
  return (
    <>
      <SettingsScopePill machineOnly />
      {targets.map((m) =>
        m.online ? (
          <Design key={m.host} machine={m} />
        ) : (
          <Group key={m.host} title={m.name}>
            <Row title="3D Design" status="Offline" />
          </Group>
        ),
      )}
    </>
  );
}
