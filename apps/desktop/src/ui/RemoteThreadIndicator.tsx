import { useEffect } from "react";
import { heldBackReason } from "../acp/remote";
import { refreshRemote } from "../state/remoteAccess";
import { useApp } from "../state/store";
import { Smartphone, WifiOff } from "./icons";
import { cx, Tooltip } from "./primitives";

const POLL_MS = 2500;

function StatusChip({
  tone,
  title,
  children,
}: {
  tone: "ok" | "warn" | "idle";
  title: string;
  children: React.ReactNode;
}) {
  return (
    <Tooltip label={title}>
      <span
        className={cx(
          "inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 font-medium text-caption",
          tone === "ok"
            ? "bg-success/12 text-success"
            : tone === "warn"
              ? "bg-warning/12 text-warning"
              : "bg-fill text-fg-muted shadow-control",
        )}
      >
        {children}
      </span>
    </Tooltip>
  );
}

/**
 * Compact header pill for a thread's remote-sharing state. Polls the thread's
 * own status so it reflects changes made outside Settings.
 */
export function RemoteThreadIndicator({ sessionId }: { sessionId?: string }) {
  const remote = useApp((s) => (sessionId ? s.remoteByThread[sessionId] : undefined));
  useEffect(() => {
    if (!sessionId) return;
    void refreshRemote(sessionId);
    const timer = setInterval(() => void refreshRemote(sessionId), POLL_MS);
    return () => clearInterval(timer);
  }, [sessionId]);
  if (!sessionId || !remote) return null;
  if (!remote.shared) {
    const reason = heldBackReason(remote);
    if (!reason) return null;
    return (
      <StatusChip tone="warn" title={`Not shared with paired devices: ${reason}`}>
        <WifiOff size={12} />
        <span className="sr-only">Not shared with paired devices: {reason}</span>
      </StatusChip>
    );
  }
  const count = remote.gateway?.attachedDevices.length ?? 0;
  const label =
    count === 0
      ? "Shared with paired devices"
      : `${count} ${count === 1 ? "device" : "devices"} attached to this thread`;
  return (
    <StatusChip tone={count > 0 ? "ok" : "idle"} title={label}>
      <Smartphone size={12} />
      {count > 0 ? count : <span className="sr-only">{label}</span>}
    </StatusChip>
  );
}
