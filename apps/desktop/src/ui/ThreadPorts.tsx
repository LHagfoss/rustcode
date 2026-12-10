import { DropdownMenu } from "radix-ui";
import { useState } from "react";
import { openExternal } from "../lib/native";
import { openBrowserPreview } from "../state/browserPreview";
import {
  formatPortLabel,
  formatPortsSummary,
  killListeningPort,
  type ListeningPort,
  useListeningPorts,
} from "../state/ports";
import { useApp } from "../state/store";
import { ChevronDown, ExternalLink, Globe, Square } from "./icons";
import { MenuContent, menuItem, menuItemDanger, menuSeparator, Pill, Spinner, Tooltip } from "./primitives";

/**
 * Compact header pill for active listening TCP ports scoped to the current thread.
 * Renders nothing when no process is listening.
 */
export function ThreadPortsChip({ cwd }: { cwd: string | undefined }) {
  const selectedId = useApp((s) => s.selectedId);
  const ports = useListeningPorts(cwd);
  const [killing, setKilling] = useState<string | null>(null);

  if (!cwd || ports.length === 0) return null;

  const stop = async (target: ListeningPort) => {
    const key = `${target.pid}:${target.port}`;
    setKilling(key);
    try {
      await killListeningPort(cwd, target);
    } finally {
      setKilling(null);
    }
  };

  return (
    <DropdownMenu.Root modal={false}>
      <Tooltip label="Active local dev ports for this thread">
        <DropdownMenu.Trigger asChild>
          <Pill size="sm" className="shrink-0">
            <span aria-hidden className="size-1.5 rounded-full bg-success" />
            <span className="font-mono">{formatPortsSummary(ports)}</span>
            <ChevronDown size={12} />
          </Pill>
        </DropdownMenu.Trigger>
      </Tooltip>
      <MenuContent align="start" className="w-64">
        {ports.map((port, index) => {
          const key = `${port.pid}:${port.port}`;
          const busy = killing === key;
          return (
            <div key={key}>
              {index > 0 && <DropdownMenu.Separator className={menuSeparator} />}
              <div className="flex items-center justify-between px-2 py-1 text-caption text-fg-muted">
                <span className="font-medium text-fg">{formatPortLabel(port)}</span>
                <span className="truncate font-mono">
                  {port.processName} · {port.pid}
                </span>
              </div>
              {selectedId && (
                <DropdownMenu.Item
                  className={menuItem}
                  onSelect={() => void openBrowserPreview(selectedId, port.url)}
                >
                  <Globe size={12} className="shrink-0" />
                  <span className="truncate">Preview in panel</span>
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Item className={menuItem} onSelect={() => openExternal(port.url)}>
                <ExternalLink size={12} className="shrink-0" />
                <span className="truncate">Open {port.url}</span>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className={`${menuItem} ${menuItemDanger}`}
                disabled={busy}
                onSelect={() => void stop(port)}
              >
                {busy ? <Spinner size={12} /> : <Square size={12} className="shrink-0" />}
                <span>Stop process</span>
              </DropdownMenu.Item>
            </div>
          );
        })}
      </MenuContent>
    </DropdownMenu.Root>
  );
}

/** A row action in the ports section: a 24px icon button that fills on hover. */
const portAction = "grid size-6 place-items-center rounded-sm text-fg-muted disabled:opacity-40";

/**
 * Silent-when-empty section in `ThreadDetails` surfacing active listening ports
 * with one-click Open in browser and Kill process actions.
 */
export function ThreadPortsSection({ cwd }: { cwd: string | undefined }) {
  const selectedId = useApp((s) => s.selectedId);
  const ports = useListeningPorts(cwd);
  const [killing, setKilling] = useState<string | null>(null);

  if (!cwd || ports.length === 0) return null;

  const stop = async (target: ListeningPort) => {
    const key = `${target.pid}:${target.port}`;
    setKilling(key);
    try {
      await killListeningPort(cwd, target);
    } finally {
      setKilling(null);
    }
  };

  return (
    <section className="mx-2 mt-2 rounded-lg bg-fill-subtle p-2 text-callout">
      <div className="flex items-center gap-1.5">
        <Globe size={13} className="shrink-0 text-fg-muted" />
        <span className="font-medium text-fg">Listening ports</span>
        <span className="text-caption text-fg-muted tabular">{ports.length}</span>
      </div>
      <ul className="mt-1.5 -mx-1 flex flex-col">
        {ports.map((port) => {
          const key = `${port.pid}:${port.port}`;
          const busy = killing === key;
          const name = (
            <>
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
              <span className="min-w-0 flex-1 text-left">
                <span className="flex items-baseline gap-1.5">
                  {port.label && <span className="truncate font-medium text-fg">{port.label}</span>}
                  <span
                    className={`shrink-0 font-mono text-caption ${port.label ? "text-fg-muted" : "text-fg"}`}
                  >
                    :{port.port}
                  </span>
                </span>
                <span className="block truncate text-caption text-fg-muted">
                  {port.processName} · PID {port.pid}
                </span>
              </span>
            </>
          );
          return (
            <li key={key} className="flex items-center gap-1 rounded-md hover:bg-fill-subtle">
              {selectedId ? (
                <Tooltip label={`Preview ${port.url} in the side panel`}>
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5"
                    onClick={() => void openBrowserPreview(selectedId, port.url)}
                  >
                    {name}
                  </button>
                </Tooltip>
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5">{name}</div>
              )}
              <span className="flex shrink-0 items-center gap-0.5 pr-1">
                <Tooltip label={`Open ${port.url} in the browser`}>
                  <button
                    type="button"
                    className={`${portAction} hover:bg-fill hover:text-fg`}
                    aria-label={`Open ${port.url}`}
                    onClick={() => openExternal(port.url)}
                  >
                    <ExternalLink size={12} />
                  </button>
                </Tooltip>
                <Tooltip label={`Stop ${port.processName} (PID ${port.pid})`}>
                  <button
                    type="button"
                    className={`${portAction} hover:bg-danger/12 hover:text-danger`}
                    aria-label={`Stop ${port.processName}`}
                    disabled={busy}
                    onClick={() => void stop(port)}
                  >
                    {busy ? <Spinner size={12} /> : <Square size={10} />}
                  </button>
                </Tooltip>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
