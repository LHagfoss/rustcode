// The `~/.ssh/config` hosts, offered where a target is typed: Add machine › SSH and
// Machines › ‹machine› › Routes › Add route. Both hide what is already saved and narrow the
// list to what is typed, so nobody memorises an alias the file already defines.

import { useEffect, useState } from "react";
import { listSshConfigHosts, type SshConfigHost } from "../state/machines";
import { Terminal } from "./icons";
import { filterSshConfigHosts, formatSshConfigDetail } from "./machineLabels";
import { cx } from "./primitives";
import { Action } from "./settingsKit";

/** Every concrete host in `~/.ssh/config`, read once when the pane opens. */
export function useSshConfigHosts(): SshConfigHost[] {
  const [hosts, setHosts] = useState<SshConfigHost[]>([]);
  useEffect(() => {
    let active = true;
    void listSshConfigHosts().then((read) => {
      if (active) setHosts(read);
    });
    return () => {
      active = false;
    };
  }, []);
  return hosts;
}

/**
 * The config hosts that fit, as rows: the alias, where it signs in, and the pane's own action.
 * `value` narrows them, `taken` leaves out the destinations already saved, and `onPick` fills
 * the pane's field while `onChoose` does what its button says.
 */
export function SshHostRows({
  value,
  taken,
  action,
  disabled,
  onPick,
  onChoose,
}: {
  value: string;
  taken: readonly string[];
  action: string;
  disabled?: boolean;
  onPick: (alias: string) => void;
  onChoose: (alias: string) => void;
}) {
  const hosts = useSshConfigHosts();
  const rows = filterSshConfigHosts(hosts, taken, value).slice(0, 6);
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-caption text-fg-faint">From ~/.ssh/config</span>
      <div className="rule-rows overflow-hidden rounded-xl border border-border bg-surface">
        {rows.map((host) => {
          const detail = formatSshConfigDetail(host);
          const selected = value.trim() === host.alias;
          return (
            <div
              key={host.alias}
              className={cx(
                "flex items-center gap-2 px-3 py-2",
                selected ? "bg-fill-subtle" : "hover:bg-fill-subtle",
              )}
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                onClick={() => onPick(host.alias)}
                disabled={disabled}
              >
                <Terminal size={13} className="shrink-0 text-fg-muted" />
                <span className="truncate font-mono text-callout text-fg">{host.alias}</span>
                {detail !== host.alias && (
                  <span className="min-w-0 truncate font-mono text-caption text-fg-faint">{detail}</span>
                )}
              </button>
              <Action size="sm" quiet={!selected} disabled={disabled} onClick={() => onChoose(host.alias)}>
                {action}
              </Action>
            </div>
          );
        })}
      </div>
    </div>
  );
}
