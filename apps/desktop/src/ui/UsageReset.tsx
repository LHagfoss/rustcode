import { useEffect, useState } from "react";
import { Method } from "../acp/types";
import { request } from "../state/store";
import { RefreshCw } from "./icons";
import { Spinner } from "./primitives";
import { Action } from "./settingsKit";

interface Offer {
  count: number;
  kind: string;
  key: string;
}

export function resetMessage(status?: string) {
  switch (status) {
    case "reset":
      return "Reset applied.";
    case "nothing":
      return "This account hasn’t reached its limit yet.";
    case "changed":
      return "This reset is no longer available.";
    case "cooldown":
      return "Claude requires a wait between resets. Try again later.";
    default:
      return "Couldn’t confirm the reset. Refresh usage before trying again.";
  }
}

export function UsageReset({
  id,
  fingerprint,
  name,
  readAt,
  refresh,
}: {
  id: string;
  fingerprint: string;
  name: string;
  readAt?: number | null;
  refresh: () => void;
}) {
  const [offer, setOffer] = useState<Offer>();
  const [phase, setPhase] = useState<"idle" | "confirm" | "busy">("idle");
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (!readAt) return;
    let active = true;
    setOffer(undefined);
    setPhase((current) => (current === "confirm" ? "idle" : current));
    void request<Offer>(Method.usageReset, { id, fingerprint })
      .then((result) => {
        if (active && result?.count > 0 && result.key) setOffer(result);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [id, fingerprint, readAt]);

  async function consume() {
    if (!offer || phase !== "confirm") return;
    setPhase("busy");
    try {
      const result = await request<{ status: string }>(
        Method.usageReset,
        { id, fingerprint, confirm: offer.key },
        25000,
      );
      setMessage(resetMessage(result.status));
    } catch {
      setMessage(resetMessage());
    }
    setOffer(undefined);
    setPhase("idle");
    refresh();
  }

  if (!offer && !message && phase !== "busy") return null;
  const kind = offer && ["weekly", "session", "full", "Fable"].includes(offer.kind) ? `${offer.kind} ` : "";
  return (
    <div
      className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-fill-subtle px-3 py-2 text-callout"
      aria-live="polite"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {phase === "busy" ? <Spinner size={14} /> : <RefreshCw size={14} className="shrink-0 text-accent" />}
        <div className="flex min-w-0 flex-col">
          {phase === "busy" ? (
            <span className="text-fg-muted">Applying reset…</span>
          ) : offer && phase === "confirm" ? (
            <span className="text-fg">
              Use one {kind}reset for {name} on this computer? This can’t be undone.
            </span>
          ) : offer ? (
            <span className="font-medium text-fg">
              {offer.count} {offer.count === 1 ? "reset" : "resets"} available
            </span>
          ) : null}
          {message && <span className="text-caption text-fg-muted">{message}</span>}
        </div>
      </div>
      {phase !== "busy" && offer && (
        <div className="flex shrink-0 items-center gap-1.5">
          {phase === "confirm" ? (
            <>
              <Action size="sm" quiet onClick={() => setPhase("idle")}>
                Cancel
              </Action>
              <Action size="sm" prominent onClick={consume}>
                Confirm reset
              </Action>
            </>
          ) : (
            <Action
              size="sm"
              onClick={() => {
                setMessage("");
                setPhase("confirm");
              }}
            >
              Use reset
            </Action>
          )}
        </div>
      )}
    </div>
  );
}
